# Kubernetes on EKS

The pods of one Deployment or StatefulSet of an Amazon EKS cluster, behind an Application Load Balancer of the AWS Load
Balancer Controller: the nap scales the owner to 0 through its `scale` subresource once its pods are drained, the wake
gives back its replicas. Kubernetes workloads are onboarded from the manager.

```mermaid
flowchart LR
  V(["Visitor"]) --> ALB{"ALB of the<br/>AWS Load Balancer Controller"}
  ALB -->|"Dormeto's rule, just before yours<br/>awake: weight 1"| DTG["Dormeto's target group<br/>for your Service"]
  ALB -.->|"asleep: weight 1"| WTG["Waker target group"]
  ALB -.->|"your rule, covered"| TG["Your target group"]
  subgraph EKS["EKS cluster, your namespace"]
    DI["Dormeto's Ingress<br/>in your IngressGroup"]
    OWN["Deployment or StatefulSet"]
    PODS["Pods"]
    KEDA["KEDA ScaledObject<br/>optional"]
  end
  DTG --> PODS
  TG --> PODS
  OWN --> PODS
  WTG --> W["Waker Lambda"]
  W -->|"wake"| C["Controller Lambda"]
  C -->|"patch the weights"| DI
  C -->|"scale subresource<br/>replicas 0 / N"| OWN
  C -->|"paused-replicas"| KEDA
  C -->|"DescribeRules<br/>until the weights show"| ALB
  DI -.->|"the controller writes the rule"| ALB
```

The diagram shows the `ingress` switch. The router calls the cluster's API over HTTPS from outside any VPC, with an EKS
token signed by its role.

## How the waker is switched in

The AWS Load Balancer Controller deletes listener rules it does not own, so the switch lives in the Kubernetes or AWS
objects it reads. The onboarding picks the mode from how your Service is exposed.

| Your setup | Switch | What Dormeto changes | Your objects |
|---|---|---|---|
| A TargetGroupBinding to a load balancer you own | `rule` | Your listener rules, as for any workload: shadow rules with weights | Untouched in the cluster |
| An Ingress in an IngressGroup (`group.name`) | `ingress` | Adds its Ingress `dormeto-<workload id>` to the group, ranked just before yours (`group.order`), with your rule's host, paths, conditions, `listen-ports` and target group annotations, forwarding by `actions.dormeto` to your Service and to the waker | Never changed |
| An Ingress outside any group | `patched-ingress` | Patches your Ingress: the paths leading to the Service use `actions.dormeto`. Offboarding restores it exactly | Patched |

In the `ingress` mode, the controller gives Dormeto's Ingress its own target group for your Service. While Dormeto's
rule is there, that target group takes the workload's requests: the idle check counts both target groups, and the wake
waits for a healthy target in Dormeto's.

After each switch, the router reads the load balancer's rule every 2 s until it shows the weights, at most 120 s (the
controller takes about 2 s, the load balancer about 11 s more).

## Services

- **Amazon EKS:** `eks:DescribeCluster` (the endpoint and its certificate authority), and access entries for the
  router's roles in the Kubernetes group `dormeto:router`.
- **The Kubernetes API:** the owner's `scale` subresource, pods, events, Ingresses, KEDA ScaledObjects.
- **AWS Load Balancer Controller:** writes the rules and target groups from the Ingresses.
- **Elastic Load Balancing:** reading the rules and the target groups' health, and the rules themselves in `rule` mode.
- **AWS Lambda, DynamoDB, EventBridge Scheduler, CloudWatch:** the router itself.

The group `dormeto:router` gets the rights of [`kubernetes/dormeto-router.yaml`](../../kubernetes/dormeto-router.yaml),
and nothing else (no Secrets):
- read Deployments, StatefulSets, ReplicaSets, Pods, Services, Events, Ingresses, HorizontalPodAutoscalers and KEDA
  ScaledObjects, and get Nodes;
- get and patch the `scale` subresource of Deployments and StatefulSets;
- patch ScaledObjects;
- create, patch and delete Ingresses.

A ValidatingAdmissionPolicy (Kubernetes 1.30 or later) lets the group create and delete only the Ingresses labelled
`dormeto.com/managed`, and never add or remove that label. The manager makes the access entries when it installs the
router, or the [`eks-access`](../../terraform/modules/eks-access) Terraform module does. The controller's `clusterCheck`
action names any right that is missing, and the onboarding refuses a workload until nothing is.

## Wake time

- **22–26 s measured with pods on EC2 nodes** (9 wakes across a Deployment, a StatefulSet, a Deployment with an HPA, a
  lone Ingress and a TargetGroupBinding).
- **62–74 s measured with pods on Fargate** (2 wakes).

The test pods request 100m CPU and 128 MiB, and their health checks use the AWS Load Balancer Controller's defaults
(every 15 s, 2 healthy checks). Fargate provisions a node for each pod, hence the longer time. When no node has room for
the pods, Karpenter or the Cluster Autoscaler must launch one first, which adds the node's launch and join time. The
wake timeout's 600 s default leaves room for it.

## Behavior

**Nap.**
1. The waker is switched in (above), and the router waits until the load balancer shows it. If the switch does not show
   within 120 s, the nap is cancelled and the workload stays awake (cause `switch-failed`).
2. The drain (30 s). A request now cancels the nap.
3. A KEDA ScaledObject targeting the owner is paused at 0 (`autoscaling.keda.sh/paused-replicas: "0"`). A pause of your
   own is recorded and given back at the wake.
4. The owner's `scale` subresource is set to 0 replicas. An HPA needs nothing: it leaves a target at 0 replicas alone.
5. The router waits until the owner has no pod left, terminating ones included (every 3 s, at most 5 minutes), then up
   to 2 minutes for the target group to release them.

A nap took 34–37 s.

**Wake.**
1. The owner's `scale` subresource gets back its recorded replicas, at least 1.
2. A KEDA ScaledObject gets back its own pause, or none.
3. Every 30 s, the router reads the pods' Warning events:
   - `FailedScheduling` is a `capacity` failure, waited out until the wake timeout, since a node may come;
   - image pull errors and crash loops are `configuration` failures and end the wake at once.
4. A call to the cluster that fails (the scale, a patch) ends the wake and says why: a 401 or 403 is `permission`, a
   429 `throttled`, an unreachable cluster or a 5xx `cluster`.
5. At the first healthy target, the waker is switched out, and the router waits again until the load balancer shows it.

**GitOps and drift.** Kubernetes changes do not reach CloudTrail, so the 5-minute check looks for them:
- replicas set while the workload sleeps (a GitOps tool resetting them) make the workload awake, recorded as a drift,
  not a visitor's wake;
- Dormeto's Ingress changed or deleted, or the patch of a lone Ingress reverted, is applied again and recorded as a
  drift.

GitOps tools must ignore what Dormeto changes: the owner's `spec.replicas`, the ScaledObject's
`autoscaling.keda.sh/paused-replicas` annotation and, for a patched Ingress, its `alb.ingress.kubernetes.io/actions.dormeto`
annotation and the patched paths' backends. The onboarding dialog gives the snippet.

## Limits

- **EKS only, with the API reachable by the router.** The router's Lambdas run outside any VPC, so they call a public
  endpoint open to every address directly. A private endpoint, or a public one limited to some addresses, needs private
  access on: the calls then go through a proxy function in the cluster's VPC (one per cluster, named
  `<router name>-kube-<cluster>`). The manager installs it with the router; with a router written in Terraform, apply the
  module `kubernetes-proxy` for each such cluster. A public endpoint limited to some addresses with private access off is
  ineligible: turn private access on. Kubernetes outside EKS is not supported.
- **Access entries.** A cluster in `CONFIG_MAP` mode (aws-auth only) needs the router's roles mapped to the group
  `dormeto:router` by hand, or a switch to `API_AND_CONFIG_MAP`.
- **Kubernetes 1.30 or later** for the admission policy. On older clusters the group's Ingress rights are not narrowed.
- **AWS Load Balancer Controller and an ALB.** Network Load Balancers and Services of type `LoadBalancer` are not
  supported.
- **Deployments and StatefulSets only.** DaemonSets, Jobs, bare pods and Argo Rollouts are refused.
- **A KEDA ScaledObject with `minReplicaCount: 0`** (router 0.45.0) is refused at the preview and at
  the onboarding, before anything is changed, because KEDA would scale the owner to zero by itself while the workload
  is awake: "KEDA scales `<owner>` to zero itself (`minReplicaCount: 0`): set it to 1 or more for Dormeto to nap it". An
  unset `minReplicaCount` counts as KEDA's default, 0. Set it to 1 or more, then onboard again. A cluster with no KEDA,
  or with no ScaledObject for the owner, is onboarded as usual, and a workload already onboarded is left as it is.
- **One owner per target group.** If the target group holds pods of another owner (a canary with the same labels), the
  workload is ignored.
- **ip targets.** Tested with pods registered as ip targets (`target-type: ip`). Instance targets are untested.
- **One rule of your Ingress per workload.** Dormeto copies one rule (host) and its paths that lead to the Service. Any
  other listener rule forwarding to the same target group is an issue and blocks naps.
- **Group-wide annotations are not copied** (certificates, scheme, SSL redirect): they already apply to the whole
  IngressGroup.
- **Only requests through the load balancer wake the workload.** Calls from inside the cluster to the Service do not.
- **Wake timeout.** 600 s by default (the levels' built-in; the manager's onboarding leaves it to them), 1800 s with a database companion.
- **A forced offboarding gives the replicas back, and waits for no pod.** Not released yet: router 0.46.0. An asleep or
  failed Kubernetes workload is offboarded without `force` too: its replicas are given back, KEDA unpaused, and the switch
  goes once a pod is healthy. With `force: true`, the onboarder's `offboard` gives the replicas back and removes the switch
  at once, and replicas it cannot give back (the cluster no longer answers, the owner is gone) stop nothing: the step
  `restore replicas` is `failed`, the owner is named under `left`, and `notGivenBack` says what to do: `Deployment demo/web
  is at 0 replicas: scale it back to 2`, with the ScaledObject's annotation to remove first when KEDA is paused. The
  workload's stopped databases are named there too. The switch itself needs the cluster for an Ingress: when it cannot be
  given back, the offboarding is left incomplete, as without `force`.
  The [README](../../README.md) has the answer, the two states refused and the check's hold.
