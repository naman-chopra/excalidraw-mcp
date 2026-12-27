# Windows service setup

The daemon is a plain Node program and works the same on Windows. Pick one of
the options below and use **absolute paths** (JSON strings need doubled
backslashes, or use forward slashes).

Files: `C:\Users\you\.excalidraw-mcp\tokens.json` (0600 equivalent is per-user
ACLs — keep the data directory under your profile or a dedicated service
account), drawings in the workspace roots from your config.

Generate a certificate first (OpenSSL must be on PATH, e.g. from Git for
Windows):

```powershell
node C:\src\excalidraw-mcp\packages\daemon\dist\cli.js cert
# trusted local option: mkcert -cert-file $HOME\.excalidraw-mcp\certs\cert.pem -key-file $HOME\.excalidraw-mcp\certs\key.pem localhost 127.0.0.1
# then import the cert into CurrentUser\Root (Trusted Root Certification Authorities)
```

## Option A — Task Scheduler (per-user, runs at logon)

```powershell
$node = (Get-Command node).Source
$repo = 'C:\src\excalidraw-mcp'
$action = New-ScheduledTaskAction -Execute $node `
  -Argument "`"$repo\packages\daemon\dist\cli.js`" serve --config `"$HOME\.excalidraw-mcp\config.json`"" `
  -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'Excalidraw MCP' -Action $action -Trigger $trigger -Settings $settings -Description 'Excalidraw MCP daemon'
Start-ScheduledTask -TaskName 'Excalidraw MCP'
```

Check it:

```powershell
Invoke-WebRequest https://127.0.0.1:7823/healthz -SkipCertificateCheck | Select-Object -Expand Content
node $repo\packages\daemon\dist\cli.js doctor --json
```

## Option B — NSSM (true service, runs before login)

Run the service as a dedicated account that owns the data dir and workspace
roots (or as yourself with the "Log on as" set to your account).

```powershell
# nssm.exe from https://nssm.cc (or use WinSW: winsw install exm.xml)
nssm install ExcalidrawMCP "C:\Program Files\nodejs\node.exe" "C:\src\excalidraw-mcp\packages\daemon\dist\cli.js serve --config C:\Users\you\.excalidraw-mcp\config.json"
nssm set ExcalidrawMCP AppDirectory "C:\src\excalidraw-mcp"
nssm set ExcalidrawMCP AppEnvironmentExtra HOME=C:\Users\you NODE_ENV=production
nssm set ExcalidrawMCP AppStdout "C:\Users\you\.excalidraw-mcp\logs\out.log"
nssm set ExcalidrawMCP AppStderr "C:\Users\you\.excalidraw-mcp\logs\err.log"
nssm set ExcalidrawMCP AppExit Default Restart
nssm start ExcalidrawMCP
```

TLS trust for a service account: import the certificate into
`LocalMachine\Root` (or use `mkcert -install` for the machine). Node clients
can instead set `NODE_EXTRA_CA_CERTS=C:\Users\you\.excalidraw-mcp\certs\cert.pem`.

## Firewall / remote access

Leave `host` as `127.0.0.1` unless a LAN client needs the server. If you bind
`0.0.0.0` or a LAN IP, TLS is mandatory (plain HTTP is refused on non-loopback
hosts) and you should allow only your private subnets:

```powershell
New-NetFirewallRule -DisplayName 'Excalidraw MCP (LAN)' -Direction Inbound -Protocol TCP -LocalPort 7823 -RemoteAddress LocalSubnet -Action Allow
```

Add the machine name or LAN IP to `allowedHosts` if clients use a hostname
other than the bound address/localhost.
