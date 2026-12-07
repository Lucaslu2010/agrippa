@echo off
setlocal
if not defined GUARDIAN_BUS_AUTH_KEY (
  echo GAP v2 requires GUARDIAN_BUS_AUTH_KEY from your private secret configuration.
  echo Do not place the payload passphrase GUARDIAN_KEY on a public relay.
  exit /b 2
)
if not defined GUARDIAN_BUS_STATE (
  if not defined LOCALAPPDATA (
    echo Set GUARDIAN_BUS_STATE to a dedicated private SQLite path.
    exit /b 2
  )
  set "GUARDIAN_BUS_STATE=%LOCALAPPDATA%\Guardian\relay\bus-v2.sqlite3"
)
rem Keep plaintext WebSocket on loopback behind an operator-configured TLS proxy.
"%~dp0gap-bus.exe" 127.0.0.1:9500
endlocal
