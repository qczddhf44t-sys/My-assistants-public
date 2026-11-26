# Access, costs and account eligibility

[Home](../README.md) · [Oracle](ORACLE.md) · [Paid alternative](PAID-HOSTING.md)

Checked against official documentation on **12 November 2026**. No billable resource was provisioned and no paid fallback is enabled.

| Question | Verified documentation | This account / deployment |
| --- | --- | --- |
| Can a subscription be used officially? | OpenAI documents integrating Codex into applications through its [SDK](https://learn.chatgpt.com/docs/codex-sdk), and [ChatGPT sign-in](https://learn.chatgpt.com/docs/auth) provides subscription access. API-key usage is separately billed. | Official app-server protocol and fresh-login detection were exercised. The assistant's dedicated account login is still missing; plan eligibility is unverified. |
| Which models and limits? | [Pricing and availability](https://learn.chatgpt.com/docs/pricing) depend on plan; Plus lists GPT-6.1 Sol and GPT-6 Luna. This is documentation, not proof of access. | No model access is assumed. Settings queries the signed-in account's model list and reported rate-limit windows. No remaining percentage is invented when unavailable. |
| Tools included? | [App-server](https://learn.chatgpt.com/docs/app-server) exposes authentication, streamed events and account usage information. This does not make separately hosted services free. | The application provides its own file, memory, Linux desktop and page-reading tools. Native model-side shell/plugins are disabled in the planner. Connected apps, Orgo and voice require their own setup. |
| Can Oracle be free here? | [Always Free resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) currently list A1 Arm compute up to 1,500 OCPU-hours and 9,000 GB-hours monthly, equivalent to 2 OCPUs / 12 GB, with 200 GB combined boot/block storage. | The user has no Oracle machine. Home region, tenancy eligibility, unused quota and regional capacity have not been verified. |
| Operational limits? | Oracle's resource guide describes seven-day idle reclamation criteria. Its [FAQ](https://www.oracle.com/cloud/free/faq/) covers capacity shortages, account verification, lack of SLA/support and account inactivity. | Always Free cannot be promised as an uninterrupted personal server. Backups outside the VM remain necessary. |

Current additional service spend is **€0**: everything exercised runs locally, and model calls were simulated unless explicitly marked otherwise in [acceptance evidence](ACCEPTANCE.md). Electricity, bandwidth and the existing subscription are not included in that number.

A future €0 hosting/model path is conditional on an eligible Oracle allocation, available subscription usage and existing account billing settings. The app does not enable top-ups or paid fallback; pre-existing account credit/billing rules still need checking after sign-in. We have not verified those rules for this owner. A free HTTPS certificate does not include a domain registration. Private SSH forwarding can avoid a public domain while retaining authenticated access.

Separately paid possibilities are Grok text/speech, Orgo computers, Composio usage above any included tier, an OpenAI API key, purchased ChatGPT credits, a paid VM, a new domain, offsite backup storage, or notification delivery services. Their environment variables are blank/disabled by default. Voice is intentionally unavailable. There is no automatic account creation or automatic server purchase.

An exact Hetzner monthly quote has **not** been established: region, machine, IPv4 choice, backups and VAT need a current checkout quote. Its [official pricing page](https://www.hetzner.com/cloud/) is dynamic and did not expose an all-in amount in the fetched page. The paid route remains disabled, and approval with an exact quote is required before any paid action.
