# Installing the assistant on Oracle Cloud

This guide puts the assistant online on an **Oracle Always Free Ampere A1** VM. The Mac can be turned off: the Oracle server keeps the history and runs the routines. Don't turn on any paid resource.

## 1. Create the account and the VM

1. Create an account yourself on [Oracle Cloud Free Tier](https://www.oracle.com/cloud/free/). Keep your password and SSH key private.
2. In **Compute → Instances → Create instance**, pick an **Ubuntu** image marked *Always Free eligible*.
3. Pick the **VM.Standard.A1.Flex (Ampere ARM)** shape, with **at most 2 OCPUs and 12 GB of memory**, and only if the summary says *Always Free*. Oracle can run out of capacity for a while: wait or try another availability domain, without switching to a paid offer.
4. Note the public IPv4 address and download the suggested SSH key, or use your own key.

## 2. Open web traffic in Oracle

On the VM page, open the subnet, then its **Security List**. Add two *Ingress* rules:

- source `0.0.0.0/0`, protocol TCP, destination port `80`;
- source `0.0.0.0/0`, protocol TCP, destination port `443`.

Keep SSH port `22` limited to your IP address if you can. Never open the internal ports `8787`, `5900`, `6080` or `8090`.

## 3. Deploy from the Mac with one command

From `~/clone-app` on the Mac, run:

```sh
./deploy/oracle-deploy.sh
```

The script uses the key `~/.ssh/oracle_assistant_rsa`, transfers only the code that's needed, generates the admin password and secrets, builds the containers and checks HTTPS. The password is never shown. It's kept only in `~/.assistant-credentials/admin-credentials.txt` on the Mac (mode `600`) and in the VM's secret `.env` file.

The script also checks that the TCP 80 and 443 rules come before Oracle's `REJECT` rule, then saves the configuration with `netfilter-persistent`. It's safe to rerun: running it again updates the code without replacing existing data or secrets.

## 4. Open it on Mac and iPhone

1. On the Mac, open `https://203-0-113-10.sslip.io` and use the password kept in the private credentials file.
2. In **My tasks → Settings**, click **Connect ChatGPT** and sign in on the official page. Never copy a token or password into the chat.
3. On the iPhone, open the exact same address in Safari, log in, then tap **Share → Add to Home Screen → Add**.

Both devices use the same database on Oracle: conversations, results, memory and routines stay in sync.

For backups, updates and troubleshooting, see the [Oracle technical reference](docs/ORACLE.md) and the [operations guide](docs/OPERATIONS.md).
