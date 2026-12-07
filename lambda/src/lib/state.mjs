export const STATES = Object.freeze({
  AWAKE: 'AWAKE',
  NAPPING: 'NAPPING',
  ASLEEP: 'ASLEEP',
  WAKING: 'WAKING',
  FAILED: 'FAILED',
});

const itemKey = (workloadId, sk) => ({ pk: { S: `WL#${workloadId}` }, sk: { S: sk } });
const listKey = (name, sk) => ({ pk: { S: `LIST#${name}` }, sk: { S: sk } });
// Pause of the router (workloadId null) or of a workload: PAUSE for an operator's pause, PAUSE#<id> for an exclusion's.
const pauseKey = (workloadId, exclusionId) => ({ pk: { S: workloadId ? `WL#${workloadId}` : 'ROUTER' }, sk: { S: exclusionId ? `PAUSE#${exclusionId}` : 'PAUSE' } });
// The waiting page's levels (branded waiting page design §5) kept in the table: 'router', or a workload { workloadId } (a workload
// may be named 'router'). The organization's is in the manager's settings.json (lib/organization-page.mjs), never here.
const pageKey = (level) => {
  if (level === 'router') return { pk: { S: 'ROUTER' }, sk: { S: 'PAGE' } };
  if (typeof level?.workloadId === 'string' && level.workloadId) return itemKey(level.workloadId, 'PAGE');
  throw new TypeError(`unknown waiting page level: ${JSON.stringify(level)}`);
};
const PAGE_FIELDS = ['mode', 'icon', 'title', 'description', 'html'];
const pauseOf = (item) => ({ workloadId: item.pk.S === 'ROUTER' ? null : item.pk.S.slice(3), ...JSON.parse(item.pause.S) });

export const DAY_MS = 86_400_000;
const STATS_TTL_DAYS = 35;
export const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

// Daily statistics item → { ignored: { reason: n }, deferred: { reason: n }, wakes: { trigger: n } }, added into `into`.
export function addStats(into, item) {
  for (const [name, attr] of Object.entries(item)) {
    if (!('N' in attr) || name === 'expiresAt') continue;
    const n = Number(attr.N);
    // `deferred` (router 0.8.0) counted browser-mode deferrals only.
    if (name === 'deferred') into.deferred['browser mode'] = (into.deferred['browser mode'] ?? 0) + n;
    else if (name.startsWith('deferred:')) into.deferred[name.slice(9)] = (into.deferred[name.slice(9)] ?? 0) + n;
    else if (name.startsWith('ignored:')) into.ignored[name.slice(8)] = (into.ignored[name.slice(8)] ?? 0) + n;
    else if (name.startsWith('wake:')) into.wakes[name.slice(5)] = (into.wakes[name.slice(5)] ?? 0) + n;
  }
  return into;
}
export const emptyStats = () => ({ ignored: {}, deferred: {}, wakes: {} });

export function toValue(value) {
  if (typeof value === 'string') return { S: value };
  if (typeof value === 'number') return { N: String(value) };
  if (typeof value === 'boolean') return { BOOL: value };
  throw new TypeError(`unsupported value type: ${typeof value}`);
}

export function fromItem(item) {
  const out = {};
  for (const [name, attr] of Object.entries(item)) {
    if ('S' in attr) out[name] = attr.S;
    else if ('N' in attr) out[name] = Number(attr.N);
    else if ('BOOL' in attr) out[name] = attr.BOOL;
  }
  return out;
}

// Same semantics as the DynamoDB condition built by buildTransition (used by test fakes).
export function matches(run, cond) {
  if (![].concat(cond.state).includes(run.state)) return false;
  if (cond.wakeId !== undefined && run.wakeId !== cond.wakeId) return false;
  if (cond.pendingWake === false && run.pendingWake === true) return false;
  if (cond.olderThan && !(run[cond.olderThan.field] < cond.olderThan.ms)) return false;
  return true;
}

export function buildTransition({ table, workloadId, cond, set = {}, remove = [], increment = [], now }) {
  const names = { '#state': 'state', '#version': 'version', '#updatedAt': 'updatedAt' };
  const values = { ':one': { N: '1' }, ':zero': { N: '0' }, ':now': { N: String(now) } };

  const stateRefs = [].concat(cond.state).map((state, i) => {
    values[`:s${i}`] = { S: state };
    return `:s${i}`;
  });
  const conditions = [`#state IN (${stateRefs.join(', ')})`];
  if (cond.wakeId !== undefined) {
    names['#wakeId'] = 'wakeId';
    values[':cwakeId'] = { S: cond.wakeId };
    conditions.push('#wakeId = :cwakeId');
  }
  if (cond.pendingWake === false) {
    names['#pendingWake'] = 'pendingWake';
    values[':true'] = { BOOL: true };
    conditions.push('(attribute_not_exists(#pendingWake) OR #pendingWake <> :true)');
  }
  if (cond.olderThan) {
    names['#older'] = cond.olderThan.field;
    values[':older'] = { N: String(cond.olderThan.ms) };
    conditions.push('#older < :older');
  }

  const sets = ['#version = if_not_exists(#version, :zero) + :one', '#updatedAt = :now'];
  for (const [name, value] of Object.entries(set)) {
    names[`#${name}`] = name;
    values[`:v_${name}`] = toValue(value);
    sets.push(`#${name} = :v_${name}`);
  }
  for (const name of increment) {
    names[`#${name}`] = name;
    sets.push(`#${name} = if_not_exists(#${name}, :zero) + :one`);
  }
  let expression = `SET ${sets.join(', ')}`;
  if (remove.length) {
    for (const name of remove) names[`#${name}`] = name;
    expression += ` REMOVE ${remove.map((name) => `#${name}`).join(', ')}`;
  }

  return {
    TableName: table,
    Key: itemKey(workloadId, 'RUN'),
    UpdateExpression: expression,
    ConditionExpression: conditions.join(' AND '),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
    ReturnValues: 'ALL_NEW',
  };
}

export function createStore({ dynamo, table, now = Date.now, log = null }) {
  async function update(input) {
    try {
      const out = await dynamo.updateItem(input);
      return out?.Attributes ? fromItem(out.Attributes) : {};
    } catch (err) {
      if (err?.name === 'ConditionalCheckFailedException') return null;
      throw err;
    }
  }

  async function get(workloadId, sk) {
    const { Item } = await dynamo.getItem({ TableName: table, Key: itemKey(workloadId, sk), ConsistentRead: true });
    return Item ?? null;
  }

  return {
    async getConfig(workloadId) {
      const item = await get(workloadId, 'CFG');
      return item ? JSON.parse(item.config.S) : null;
    },

    async listConfigs() {
      return (await this.listWorkloads()).configs;
    },

    // The configurations and the schedules (id → schedule) in one scan: the check reads both without a second pass.
    async listWorkloads() {
      const configs = [];
      const schedules = new Map();
      let ExclusiveStartKey;
      do {
        const page = await dynamo.scan({
          TableName: table,
          FilterExpression: '#sk IN (:cfg, :schedule)',
          ExpressionAttributeNames: { '#sk': 'sk' },
          ExpressionAttributeValues: { ':cfg': { S: 'CFG' }, ':schedule': { S: 'SCHEDULE' } },
          ExclusiveStartKey,
        });
        for (const item of page.Items ?? []) {
          if (item.sk?.S !== 'SCHEDULE') configs.push(JSON.parse(item.config.S));
          else {
            // A schedule that cannot be read never stops the listing: its workload is listed without one.
            const workloadId = item.pk.S.slice(3);
            try {
              schedules.set(workloadId, JSON.parse(item.schedule.S));
            } catch (err) {
              log?.warn('ScheduleSkipped', { workloadId, error: err.message });
            }
          }
        }
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return { configs, schedules };
    },

    // The workload's schedule (R12), beside its configuration: `{...schedule, by, at}`.
    async getSchedule(workloadId) {
      const item = await get(workloadId, 'SCHEDULE');
      return item ? JSON.parse(item.schedule.S) : null;
    },

    async putSchedule(workloadId, schedule) {
      await dynamo.updateItem({
        TableName: table,
        Key: itemKey(workloadId, 'SCHEDULE'),
        UpdateExpression: 'SET #schedule = :schedule',
        ExpressionAttributeNames: { '#schedule': 'schedule' },
        ExpressionAttributeValues: { ':schedule': { S: JSON.stringify(schedule) } },
      });
    },

    // The schedule replaced by `next` (null removes it) only when it is still `from`, as read: a save since is kept. True
    // when written. The stored text is JSON.stringify of what was read, so the two compare as text.
    async replaceSchedule(workloadId, from, next) {
      const cond = { ConditionExpression: '#schedule = :from', ExpressionAttributeNames: { '#schedule': 'schedule' }, ExpressionAttributeValues: { ':from': { S: JSON.stringify(from) } } };
      try {
        if (next) {
          await dynamo.updateItem({
            TableName: table, Key: itemKey(workloadId, 'SCHEDULE'), UpdateExpression: 'SET #schedule = :next', ...cond,
            ExpressionAttributeValues: { ...cond.ExpressionAttributeValues, ':next': { S: JSON.stringify(next) } },
          });
        } else {
          await dynamo.deleteItem({ TableName: table, Key: itemKey(workloadId, 'SCHEDULE'), ...cond });
        }
        return true;
      } catch (err) {
        if (err?.name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },

    // True when there was one.
    async deleteSchedule(workloadId) {
      const { Attributes } = await dynamo.deleteItem({ TableName: table, Key: itemKey(workloadId, 'SCHEDULE'), ReturnValues: 'ALL_OLD' });
      return Boolean(Attributes);
    },

    async getRun(workloadId) {
      const item = await get(workloadId, 'RUN');
      return item ? fromItem(item) : null;
    },

    transition(workloadId, change) {
      return update(buildTransition({ table, workloadId, now: now(), ...change }));
    },

    // Daily counter (`ignored:<reason>`, `deferred:<reason>`, `wake:<trigger>`) in the WL#<id> / STATS#<yyyy-mm-dd> item.
    async count(workloadId, counter) {
      const t = now();
      const expires = (Math.floor(t / DAY_MS) + 1) * (DAY_MS / 1000) + STATS_TTL_DAYS * 86_400;
      await dynamo.updateItem({
        TableName: table,
        Key: itemKey(workloadId, `STATS#${utcDay(t)}`),
        UpdateExpression: 'ADD #c :one SET #exp = if_not_exists(#exp, :exp)',
        ExpressionAttributeNames: { '#c': counter, '#exp': 'expiresAt' },
        ExpressionAttributeValues: { ':one': { N: '1' }, ':exp': { N: String(expires) } },
      });
    },

    // Today and the last `days` days (today included), added up.
    async getStats(workloadId, days) {
      const t = now();
      const since = utcDay(t - (days - 1) * DAY_MS);
      const today = utcDay(t);
      const { Items = [] } = await dynamo.query({
        TableName: table,
        KeyConditionExpression: '#pk = :pk AND #sk BETWEEN :from AND :to',
        ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk' },
        ExpressionAttributeValues: { ':pk': { S: `WL#${workloadId}` }, ':from': { S: `STATS#${since}` }, ':to': { S: `STATS#${today}` } },
      });
      const total = emptyStats();
      const todayStats = emptyStats();
      for (const item of Items) {
        addStats(total, item);
        if (item.sk?.S === `STATS#${today}`) addStats(todayStats, item);
      }
      return { days, since, today: todayStats, total };
    },

    // Health of the idle check: the last check started by the schedule (manual checks do not count).
    async recordScheduledCheck(at) {
      await dynamo.updateItem({
        TableName: table,
        Key: { pk: { S: 'ROUTER' }, sk: { S: 'CHECK' } },
        UpdateExpression: 'SET #at = :at',
        ExpressionAttributeNames: { '#at': 'lastScheduledCheckAt' },
        ExpressionAttributeValues: { ':at': { N: String(at) } },
      });
    },

    // Onboarding (onboarder): the configuration item the workload module writes, and the initial runtime state. With
    // mustExist (a rename), false when the workload is gone: never written back after an offboarding.
    async putConfig(workloadId, config, { mustExist = false } = {}) {
      try {
        await dynamo.updateItem({
          TableName: table,
          Key: itemKey(workloadId, 'CFG'),
          UpdateExpression: 'SET #config = :config',
          ...(mustExist ? { ConditionExpression: 'attribute_exists(#pk)' } : {}),
          ExpressionAttributeNames: { '#config': 'config', ...(mustExist ? { '#pk': 'pk' } : {}) },
          ExpressionAttributeValues: { ':config': { S: JSON.stringify(config) } },
        });
        return true;
      } catch (err) {
        if (mustExist && err.name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },

    // false when a runtime state exists already (the Lambdas own it).
    async initRun(workloadId, at) {
      const out = await update({
        TableName: table,
        Key: itemKey(workloadId, 'RUN'),
        UpdateExpression: 'SET #state = :awake, #version = :zero, #awakeSince = :at, #holders = :zero, #wakeCount = :zero',
        ConditionExpression: 'attribute_not_exists(#pk)',
        ExpressionAttributeNames: { '#pk': 'pk', '#state': 'state', '#version': 'version', '#awakeSince': 'awakeSince', '#holders': 'holders', '#wakeCount': 'wakeCount' },
        ExpressionAttributeValues: { ':awake': { S: STATES.AWAKE }, ':zero': { N: '0' }, ':at': { N: String(at) } },
      });
      return out !== null;
    },

    // Offboarding: configuration, runtime state and pauses; the daily statistics expire by their TTL.
    async deleteWorkload(workloadId) {
      // Every page of the query: the items (a custom page, drift events) can pass the first megabyte.
      let ExclusiveStartKey;
      do {
        const page = await dynamo.query({
          TableName: table,
          KeyConditionExpression: '#pk = :pk',
          ExpressionAttributeNames: { '#pk': 'pk' },
          ExpressionAttributeValues: { ':pk': { S: `WL#${workloadId}` } },
          ConsistentRead: true,
          ExclusiveStartKey,
        });
        for (const item of (page.Items ?? []).filter((i) => !i.sk.S.startsWith('STATS#'))) {
          await dynamo.deleteItem({ TableName: table, Key: { pk: item.pk, sk: item.sk } });
        }
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
    },

    // Drift events (R4c): what the onboarder repaired, kept 90 days (WL#<id> / DRIFT#<at>#<n>).
    async putDrift(workloadId, event) {
      const expires = Math.floor(Date.parse(event.at) / 1000) + 90 * 86_400;
      await dynamo.updateItem({
        TableName: table,
        Key: itemKey(workloadId, `DRIFT#${event.at}#${Math.random().toString(36).slice(2, 8)}`),
        UpdateExpression: 'SET #event = :event, #exp = :exp',
        ExpressionAttributeNames: { '#event': 'event', '#exp': 'expiresAt' },
        ExpressionAttributeValues: { ':event': { S: JSON.stringify(event) }, ':exp': { N: String(expires) } },
      });
    },

    async listDrift(workloadId, limit = 10) {
      const { Items = [] } = await dynamo.query({
        TableName: table,
        KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
        ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk' },
        ExpressionAttributeValues: { ':pk': { S: `WL#${workloadId}` }, ':prefix': { S: 'DRIFT#' } },
        ScanIndexForward: false,
        Limit: limit,
      });
      return Items.map((item) => JSON.parse(item.event.S));
    },

    // Pauses (router management): one JSON attribute, and its time for a deletion that must not remove a newer pause.
    async putPause(workloadId, pause) {
      await dynamo.updateItem({
        TableName: table,
        Key: pauseKey(workloadId, pause.exclusionId),
        UpdateExpression: 'SET #pause = :pause, #at = :at',
        ExpressionAttributeNames: { '#pause': 'pause', '#at': 'at' },
        ExpressionAttributeValues: { ':pause': { S: JSON.stringify(pause) }, ':at': { N: String(pause.at) } },
      });
    },

    async getPauses(workloadId) {
      const { Items = [] } = await dynamo.query({
        TableName: table,
        KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :pause)',
        ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk' },
        ExpressionAttributeValues: { ':pk': pauseKey(workloadId).pk, ':pause': { S: 'PAUSE' } },
        ConsistentRead: true,
      });
      return Items.map(pauseOf);
    },

    async listPauses() {
      const pauses = [];
      let ExclusiveStartKey;
      do {
        const page = await dynamo.scan({
          TableName: table,
          FilterExpression: 'begins_with(#sk, :pause)',
          ExpressionAttributeNames: { '#sk': 'sk' },
          ExpressionAttributeValues: { ':pause': { S: 'PAUSE' } },
          ConsistentRead: true,
          ExclusiveStartKey,
        });
        pauses.push(...(page.Items ?? []).map(pauseOf));
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return pauses;
    },

    // false when `at` is given and the pause changed meanwhile (a newer pause is kept).
    async deletePause(workloadId, { exclusionId, at } = {}) {
      try {
        await dynamo.deleteItem({
          TableName: table,
          Key: pauseKey(workloadId, exclusionId),
          ...(at === undefined ? {} : { ConditionExpression: '#at = :at', ExpressionAttributeNames: { '#at': 'at' }, ExpressionAttributeValues: { ':at': { N: String(at) } } }),
        });
        return true;
      } catch (err) {
        if (err?.name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },

    // Health measured by the scheduled check (scale design §3): { at, lambda, queues, limit }.
    async getHealth() {
      const { Item } = await dynamo.getItem({ TableName: table, Key: { pk: { S: 'ROUTER' }, sk: { S: 'HEALTH' } }, ConsistentRead: true });
      return Item?.health?.S ? JSON.parse(Item.health.S) : null;
    },
    async putHealth(health) {
      await dynamo.updateItem({
        TableName: table, Key: { pk: { S: 'ROUTER' }, sk: { S: 'HEALTH' } },
        UpdateExpression: 'SET #health = :health', ExpressionAttributeNames: { '#health': 'health' }, ExpressionAttributeValues: { ':health': { S: JSON.stringify(health) } },
      });
    },

    // The waiting page of a level (design §5): its own item, never a field of the configuration (that one is scanned at every
    // check). Each field of the document is its own string attribute (mode, icon, title, description, html), so the item holds the
    // text as it is: a 256 KiB page weighs 256 KiB, not what its JSON would. { page, by, at }: by and at are absent for an item
    // Terraform wrote; an item with no mode is page null. eventual: the waker's cache reads cheaper, a minute late at worst.
    async getWaitingPage(level, { eventual = false } = {}) {
      const { Item } = await dynamo.getItem({ TableName: table, Key: pageKey(level), ConsistentRead: !eventual });
      if (!Item) return null;
      const page = typeof Item.mode?.S === 'string' ? { mode: Item.mode.S } : null;
      if (page) for (const field of PAGE_FIELDS.slice(1)) if (typeof Item[field]?.S === 'string') page[field] = Item[field].S;
      return { page, by: Item.by?.S || null, at: Item.at ? Number(Item.at.N) : null };
    },
    async putWaitingPage(level, page, { by, at }) {
      const present = PAGE_FIELDS.filter((field) => typeof page[field] === 'string');
      const absent = PAGE_FIELDS.filter((field) => !present.includes(field));
      const names = { '#by': 'by', '#at': 'at' };
      const values = { ':by': { S: String(by ?? '') }, ':at': { N: String(at) } };
      for (const field of PAGE_FIELDS) names[`#${field}`] = field;
      for (const field of present) values[`:${field}`] = { S: page[field] };
      await dynamo.updateItem({
        TableName: table, Key: pageKey(level),
        UpdateExpression: `SET ${[...present.map((f) => `#${f} = :${f}`), '#by = :by', '#at = :at'].join(', ')}${absent.length ? ` REMOVE ${absent.map((f) => `#${f}`).join(', ')}` : ''}`,
        ExpressionAttributeNames: Object.fromEntries(Object.entries(names).filter(([name]) => name === '#by' || name === '#at' || present.includes(name.slice(1)) || absent.includes(name.slice(1)))),
        ExpressionAttributeValues: values,
      });
    },
    // True when there was one.
    async deleteWaitingPage(level) {
      const { Attributes } = await dynamo.deleteItem({ TableName: table, Key: pageKey(level), ReturnValues: 'ALL_OLD' });
      return Boolean(Attributes);
    },

    // The application's favicon, read while it was awake (design §6): { icon, fetchedAt, error }, icon a data URI or null.
    async getFavicon(workloadId, { eventual = false } = {}) {
      const { Item } = await dynamo.getItem({ TableName: table, Key: itemKey(workloadId, 'FAVICON'), ConsistentRead: !eventual });
      try {
        return Item?.favicon?.S ? JSON.parse(Item.favicon.S) : null;
      } catch {
        return null;
      }
    },
    async putFavicon(workloadId, favicon) {
      await dynamo.updateItem({
        TableName: table, Key: itemKey(workloadId, 'FAVICON'),
        UpdateExpression: 'SET #favicon = :favicon', ExpressionAttributeNames: { '#favicon': 'favicon' },
        ExpressionAttributeValues: { ':favicon': { S: JSON.stringify(favicon) } },
      });
    },

    // The proxies' last pings (private EKS endpoints design §5): ROUTER / KUBE-PROXIES {<cluster>: {name, ok, version?, reason?, message?, at}}.
    async getKubeProxies() {
      const { Item } = await dynamo.getItem({ TableName: table, Key: { pk: { S: 'ROUTER' }, sk: { S: 'KUBE-PROXIES' } }, ConsistentRead: true });
      return Item?.kubeProxies?.S ? JSON.parse(Item.kubeProxies.S) : {};
    },
    async putKubeProxies(proxies) {
      await dynamo.updateItem({
        TableName: table, Key: { pk: { S: 'ROUTER' }, sk: { S: 'KUBE-PROXIES' } },
        UpdateExpression: 'SET #kubeProxies = :kubeProxies', ExpressionAttributeNames: { '#kubeProxies': 'kubeProxies' },
        ExpressionAttributeValues: { ':kubeProxies': { S: JSON.stringify(proxies) } },
      });
    },

    // The router's own settings (hibernation design §3): ROUTER / SETTINGS {hibernate?, joinMinutes?, by, at}, the whole
    // record at each write; neither set: unset, no item.
    async getRouterSettings() {
      const { Item } = await dynamo.getItem({ TableName: table, Key: { pk: { S: 'ROUTER' }, sk: { S: 'SETTINGS' } }, ConsistentRead: true });
      if (!Item?.hibernate && !Item?.joinMinutes && !Item?.defaults) return null;
      return {
        ...(Item.hibernate ? { hibernate: Item.hibernate.BOOL } : {}),
        ...(Item.joinMinutes ? { joinMinutes: Number(Item.joinMinutes.N) } : {}),
        ...(Item.defaults ? { defaults: JSON.parse(Item.defaults.S) } : {}),
        by: Item.by?.S ?? null, at: Number(Item.at?.N ?? 0),
      };
    },
    // defaults (settings at scale design §6): the router level of the workload settings, as JSON, absent when empty.
    async putRouterSettings({ hibernate, joinMinutes, defaults, by, at }) {
      const Key = { pk: { S: 'ROUTER' }, sk: { S: 'SETTINGS' } };
      const set = {
        ...(typeof hibernate === 'boolean' ? { hibernate: { BOOL: hibernate } } : {}),
        ...(typeof joinMinutes === 'number' ? { joinMinutes: { N: String(joinMinutes) } } : {}),
        ...(defaults && Object.keys(defaults).length ? { defaults: { S: JSON.stringify(defaults) } } : {}),
      };
      if (!Object.keys(set).length) {
        await dynamo.deleteItem({ TableName: table, Key });
        return;
      }
      const removed = ['hibernate', 'joinMinutes', 'defaults'].filter((name) => !(name in set));
      const values = { ...set, by: { S: String(by ?? '') }, at: { N: String(at) } };
      await dynamo.updateItem({
        TableName: table, Key,
        UpdateExpression: `SET ${Object.keys(values).map((name) => `#${name} = :${name}`).join(', ')}${removed.length ? ` REMOVE ${removed.map((name) => `#${name}`).join(', ')}` : ''}`,
        ExpressionAttributeNames: Object.fromEntries([...Object.keys(values), ...removed].map((name) => [`#${name}`, name])),
        ExpressionAttributeValues: Object.fromEntries(Object.entries(values).map(([name, value]) => [`:${name}`, value])),
      });
    },

    // The router's copy of the manager's global settings: { hibernate, joinMinutes, etag, readAt, error } (a cold Lambda reads this, never S3).
    async getManagerSettings() {
      const { Item } = await dynamo.getItem({ TableName: table, Key: { pk: { S: 'ROUTER' }, sk: { S: 'MANAGER-SETTINGS' } }, ConsistentRead: true });
      return Item?.managerSettings?.S ? JSON.parse(Item.managerSettings.S) : null;
    },
    async putManagerSettings(item) {
      await dynamo.updateItem({
        TableName: table, Key: { pk: { S: 'ROUTER' }, sk: { S: 'MANAGER-SETTINGS' } },
        UpdateExpression: 'SET #managerSettings = :managerSettings', ExpressionAttributeNames: { '#managerSettings': 'managerSettings' },
        ExpressionAttributeValues: { ':managerSettings': { S: JSON.stringify(item) } },
      });
    },

    // One check at a time (scale design §6): a lease on ROUTER / CHECK until the check ends, or expires (a check that died).
    async acquireCheckLease(holder, until, now) {
      try {
        await dynamo.updateItem({
          TableName: table, Key: { pk: { S: 'ROUTER' }, sk: { S: 'CHECK' } },
          UpdateExpression: 'SET #holder = :holder, #until = :until',
          ConditionExpression: 'attribute_not_exists(#holder) OR #until < :now',
          ExpressionAttributeNames: { '#holder': 'leaseHolder', '#until': 'leaseUntil' },
          ExpressionAttributeValues: { ':holder': { S: holder }, ':until': { N: String(until) }, ':now': { N: String(now) } },
        });
        return true;
      } catch (err) {
        if (err?.name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },

    async releaseCheckLease(holder) {
      try {
        await dynamo.updateItem({
          TableName: table, Key: { pk: { S: 'ROUTER' }, sk: { S: 'CHECK' } },
          UpdateExpression: 'REMOVE #holder, #until', ConditionExpression: '#holder = :holder',
          ExpressionAttributeNames: { '#holder': 'leaseHolder', '#until': 'leaseUntil' }, ExpressionAttributeValues: { ':holder': { S: holder } },
        });
      } catch (err) {
        if (err?.name !== 'ConditionalCheckFailedException') throw err;
      }
    },

    // Where a check stopped at its time budget: the next one starts after it (null: it reached every workload).
    async setCheckCursor(cursor) {
      await dynamo.updateItem({
        TableName: table, Key: { pk: { S: 'ROUTER' }, sk: { S: 'CHECK' } },
        UpdateExpression: cursor ? 'SET #cursor = :cursor' : 'REMOVE #cursor',
        ExpressionAttributeNames: { '#cursor': 'cursor' }, ...(cursor ? { ExpressionAttributeValues: { ':cursor': { S: cursor } } } : {}),
      });
    },

    async getCheck() {
      const { Item } = await dynamo.getItem({ TableName: table, Key: { pk: { S: 'ROUTER' }, sk: { S: 'CHECK' } }, ConsistentRead: true });
      return Item ? fromItem(Item) : null;
    },

    // IP reputation lists: LIST#<name> / META and LIST#<name> / PART#<version>#<nnnn> (gzip chunks).
    async getListMeta(name) {
      const { Item } = await dynamo.getItem({ TableName: table, Key: listKey(name, 'META'), ConsistentRead: true });
      return Item ? fromItem(Item) : null;
    },

    async setListMeta(name, set, remove = []) {
      const fields = Object.entries(set);
      const names = {};
      const values = {};
      fields.forEach(([field, value], i) => { names[`#f${i}`] = field; values[`:f${i}`] = toValue(value); });
      remove.forEach((field, i) => { names[`#r${i}`] = field; });
      const clauses = [];
      if (fields.length) clauses.push(`SET ${fields.map((_, i) => `#f${i} = :f${i}`).join(', ')}`);
      if (remove.length) clauses.push(`REMOVE ${remove.map((_, i) => `#r${i}`).join(', ')}`);
      await dynamo.updateItem({
        TableName: table,
        Key: listKey(name, 'META'),
        UpdateExpression: clauses.join(' '),
        ExpressionAttributeNames: names,
        ...(fields.length ? { ExpressionAttributeValues: values } : {}),
      });
    },

    async putListPart(name, version, index, data, expiresAt) {
      await dynamo.updateItem({
        TableName: table,
        Key: listKey(name, `PART#${version}#${String(index).padStart(4, '0')}`),
        UpdateExpression: 'SET #data = :data, #exp = :exp',
        ExpressionAttributeNames: { '#data': 'data', '#exp': 'expiresAt' },
        ExpressionAttributeValues: { ':data': { B: data }, ':exp': { N: String(expiresAt) } },
      });
    },

    async getListParts(name, version) {
      const parts = [];
      let ExclusiveStartKey;
      do {
        const page = await dynamo.query({
          TableName: table,
          KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
          ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk' },
          ExpressionAttributeValues: { ':pk': { S: `LIST#${name}` }, ':prefix': { S: `PART#${version}#` } },
          ExclusiveStartKey,
        });
        for (const item of page.Items ?? []) parts.push(item.data.B);
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return parts;
    },

    // The kinds of a workload's backends, as the idle check found them ('instance', 'asg,rds-instance'): written apart from
    // the transitions (no version change).
    async setBackendKinds(workloadId, kinds) {
      return (await update({
        TableName: table,
        Key: itemKey(workloadId, 'RUN'),
        UpdateExpression: 'SET #kinds = :kinds',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: { '#kinds': 'backendKinds' },
        ExpressionAttributeValues: { ':kinds': { S: kinds } },
      })) !== null;
    },

    // What a nap hibernated (hibernation design §4): written as soon as AWS accepts, whatever the nap does next, apart
    // from the transitions (no version change); only a wake that reaches AWAKE removes it. On an existing run only: a
    // workload offboarded meanwhile is not recorded (false), its run never written back.
    async setHibernated(workloadId, { ids, at }) {
      return (await update({
        TableName: table,
        Key: itemKey(workloadId, 'RUN'),
        UpdateExpression: 'SET #hibernated = :hibernated',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: { '#hibernated': 'hibernated' },
        ExpressionAttributeValues: { ':hibernated': { S: JSON.stringify({ ids, at }) } },
      })) !== null;
    },

    // The claim of a forced offboarding (lib/forced-offboard.mjs) removed when it is still that offboarding's: false when the run has
    // another claim, none, or is gone.
    async releaseOffboarding(workloadId, at) {
      return (await update({
        TableName: table,
        Key: itemKey(workloadId, 'RUN'),
        UpdateExpression: 'REMOVE #offboardingAt',
        ConditionExpression: '#offboardingAt = :at',
        ExpressionAttributeNames: { '#offboardingAt': 'offboardingAt' },
        ExpressionAttributeValues: { ':at': { N: String(at) } },
      })) !== null;
    },

    async setPendingWake(workloadId) {
      const out = await update({
        TableName: table,
        Key: itemKey(workloadId, 'RUN'),
        UpdateExpression: 'SET #pendingWake = :true',
        // Only the first request of a nap marks it: one log line and one counted wake per pending wake.
        ConditionExpression: '#state = :napping AND (attribute_not_exists(#pendingWake) OR #pendingWake <> :true)',
        ExpressionAttributeNames: { '#pendingWake': 'pendingWake', '#state': 'state' },
        ExpressionAttributeValues: { ':true': { BOOL: true }, ':napping': { S: STATES.NAPPING } },
      });
      return out !== null;
    },

    async tryAcquireHolder(workloadId, max) {
      const out = await update({
        TableName: table,
        Key: itemKey(workloadId, 'RUN'),
        UpdateExpression: 'ADD #holders :one',
        ConditionExpression: 'attribute_not_exists(#holders) OR #holders < :max',
        ExpressionAttributeNames: { '#holders': 'holders' },
        ExpressionAttributeValues: { ':one': { N: '1' }, ':max': { N: String(max) } },
      });
      return out !== null;
    },

    async releaseHolder(workloadId) {
      await update({
        TableName: table,
        Key: itemKey(workloadId, 'RUN'),
        UpdateExpression: 'ADD #holders :minus',
        ConditionExpression: '#holders > :zero',
        ExpressionAttributeNames: { '#holders': 'holders' },
        ExpressionAttributeValues: { ':minus': { N: '-1' }, ':zero': { N: '0' } },
      });
    },
  };
}
