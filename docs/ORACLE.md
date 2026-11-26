# Oracle Always Free — référence technique

[Home](../README.md) · [Costs and eligibility](COSTS.md) · [Operations](OPERATIONS.md)

The supplied Oracle ARM64 VM at `203.0.113.10` was deployed and verified on 12 November 2026. Caddy serves `https://203-0-113-10.sslip.io`, the health endpoint responds, and the app/desktop data use persistent Docker volumes. Account billing eligibility and future reclaim behavior can only be checked in the owner’s Oracle console.

Use the current [Oracle Always Free documentation](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) and the console's eligibility labels. The present A1 allowance is smaller than older guides that advertised 4 cores / 24 GB. Check the aggregate allowance and existing boot/storage allocations before creation. A1 capacity can be unavailable in the home region. Do not upgrade to paid resources or use trial-only resources as a substitute without an exact approved quote.

1. In the owner's Oracle account, verify the home region and remaining Always Free quota. Select an eligible A1 Ubuntu Arm64 VM, conservatively one 2-OCPU / 12-GB instance if the account's console confirms that allowance. Check boot-volume size, existing disks and network charges in the actual summary.
2. Configure SSH key access. Restrict SSH ingress to the owner's IP or use a private access path. Copy this source directory **without** `.env`, databases, caches or another application's login files.
3. From the Mac run `./deploy/oracle-deploy.sh`. The idempotent installer transfers the source, creates a mode-0600 `.env` on first deployment, keeps credentials out of output, validates the firewall order, builds and starts the stack.
4. This deployment uses `203-0-113-10.sslip.io`. sslip.io resolves the embedded IP and Caddy obtains a normal certificate automatically.
5. Set matching TCP 80/443 ingress rules in the OCI subnet Security List. The host firewall alone cannot bypass OCI's network firewall. Keep SSH restricted. The application and desktop ports are internal to Compose; never publish 8787, 5900, 6080, 8090 or the Codex process.
6. For later manual updates, from the project root run:

   ```sh
   docker compose --env-file .env -f deploy/compose.yml up -d --build
   docker compose --env-file .env -f deploy/compose.yml ps
   ```

7. Sign in with the owner password. In Workspace → Settings use the official ChatGPT device-code login. Complete that login personally. Account model availability and quota must be verified before real tasks. Do not copy tokens from the desktop ChatGPT app.
8. Run the real acceptance workflows against this host. Verify HTTPS, desktop watch and takeover, file transfer, scheduling across a restart, session history from a second device, backups and restoration. Then shut down the laptop and confirm a scheduled cloud job completes while it is off. Only that observation can establish laptop-off operation.

The supplied Compose limits allocate up to 3 GB for the app and 6 GB for the desktop, leaving room on a 12-GB machine for the OS, Caddy and overhead. These are ceilings, not measured Oracle requirements. One automatic job runs at a time; keep browser workloads modest. Local real-desktop resource measurements are recorded separately; Oracle performance remains unmeasured.

The public deployment route uses HTTPS even without a purchased domain. For a strictly private alternative, bind the application to VM loopback with `DEV_LOGIN=0` and use an SSH tunnel; HTTP is acceptable only over the loopback endpoint of that encrypted tunnel. Do not expose a development email login publicly.

Services restart automatically while the VM exists. This does not prevent Oracle from reclaiming an idle allocation. Store tested backups outside that VM; no availability promise is made for Always Free.
