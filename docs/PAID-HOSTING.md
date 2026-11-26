# Paid hosting alternative — disabled

[Home](../README.md) · [Cost checks](COSTS.md) · [Operations](OPERATIONS.md)

Hetzner or another Linux server can run the same container stack on x86_64 or Arm64. The desktop image uses Debian packages available for both architectures; only Arm64 was exercised here. A modest 2-vCPU / 8-GB-or-larger server is an initial sizing assumption, not a measured production requirement. Reduce the supplied memory ceilings if the chosen host has less RAM than the Oracle target.

No paid server, IP, backup, DNS product or model service has been purchased or enabled. The official Hetzner pricing page was inspected, but its dynamic output did not provide a verifiable all-in quote. Do not use an estimate as approval.

Before any paid action, prepare a quote from the provider's console containing the exact plan, region, hourly rate, monthly cap, currency, VAT, IPv4/IPv6 cost, disk size, backup option, bandwidth allowance, extra-traffic price, and any domain or storage charge. Present the exact total and cancellation terms to the owner and obtain approval. A resource can accrue charges even while powered off; verify the provider's deletion/billing rules before starting.

After approval and provisioning, use the owner-only HTTPS configuration in [Oracle deployment](ORACLE.md), skipping Oracle-specific account/quota steps. Verify actual deployment and laptop-off completion before claiming the server works unattended.
