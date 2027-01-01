# Set up the Windows PC

You need Windows 10 or 11, a drive with room for every library, and about 30 minutes.

## 1. Install the tools

1. Install [Docker Desktop](https://www.docker.com/products/docker-desktop/), [Tailscale](https://tailscale.com/download/windows) and [Git](https://git-scm.com/download/win).
2. In Docker Desktop, open **Settings > General** and turn on **Start Docker Desktop when you sign in**.
3. In Windows, open the power settings and set the PC to never sleep while plugged in.
4. Sign in to Tailscale on the PC.

After a restart, sign in to Windows. Docker Desktop, and so this app, does not run until someone does.

## 2. Create the folders and settings

In PowerShell, using your own drive letter:

```powershell
mkdir D:\SelfTransfer\library, D:\SelfTransfer\import
git clone https://github.com/patceledonio24/self-transfer.git
cd self-transfer
copy .env.example .env
notepad .env
```

Set `LIBRARY_PATH` and `IMPORT_PATH` to the folders, with forward slashes. Set `PUBLIC_ORIGIN` to `https://`, then this PC's full Tailscale name, which looks like `my-pc.my-tailnet.ts.net`. The [Tailscale admin console](https://login.tailscale.com/admin/machines) shows it.

## 3. Start the app

```powershell
docker compose up -d --build
docker compose exec app node dist/server/cli.js create-admin pat
```

The second command asks for a password. Replace `pat` with the username you want.

## 4. Turn on private HTTPS access

```powershell
tailscale serve --bg 3000
tailscale serve status
```

Tailscale may first ask you to turn on HTTPS certificates for your network. The address it prints must match `PUBLIC_ORIGIN`. If you change `.env`, run `docker compose up -d` again.

Do not use Tailscale Funnel and do not open ports on your router. Either one would put the sign-in page on the public internet.

On each iPhone, install Tailscale, sign in, turn it on and open the address in Safari. Family members need access too: invite them to your Tailscale network, or share only this PC with them.

## 5. Import the existing library by USB

**First check where the originals are.** On each iPhone, open **Settings > your name > iCloud > Photos**.

- If **Optimize iPhone Storage** is on, some originals are only in iCloud and USB will miss them. Download the originals from iCloud instead, and put them in the same import folder.
- If iCloud Photos is off, or **Download and Keep Originals** is on, continue.

Then:

1. In the iPhone's Photos settings, set **Transfer to Mac or PC** to **Keep Originals**. Otherwise iOS converts files while copying.
2. Connect the iPhone by USB, unlock it and tap **Trust**.
3. In File Explorer, open the iPhone's **Internal Storage** and copy everything inside it to a folder named after the username and the phone:

   ```
   D:\SelfTransfer\import\pat\iPhone 12 Pro Max\
   D:\SelfTransfer\import\pat\iPhone 16 Pro Max\
   ```

4. Wait for the copy to finish. Then open the app, go to **Settings** and choose **Scan import folder**.
5. Read the report. `.AAE` files are listed as unsupported: they only hold edits made in the Photos app.

The import makes its own copy, so you need free space for two copies until you delete the import folder. You can stop and restart a scan at any time.

## 6. Check before deleting anything from an iPhone

- Compare the number of items in the app with the number on the phone, and open a few photos and videos.
- Copy `library` to a second drive or a backup service. One copy on one PC is not a backup.

## Maintenance

| Task | Command |
| --- | --- |
| Update | `git pull`, then `docker compose up -d --build` |
| See problems | `docker compose logs --tail 100 app` |
| Reset a password | `docker compose exec app node dist/server/cli.js reset-password pat` |
| Stop | `docker compose down` |

`docker compose down -v` also deletes the app's database: accounts, upload progress and thumbnails. The originals in `library` stay, but the app would no longer list them.

To back up the database, stop the app first so the copy is complete:

```powershell
docker compose stop
docker compose cp app:/data/self-transfer.db D:\SelfTransfer\self-transfer.db
docker compose start
```
