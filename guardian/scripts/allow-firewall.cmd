@echo off
echo GAP v2 keeps plaintext port 9500 on loopback behind a TLS reverse proxy.
echo This helper does not open a public plaintext relay port.
echo Configure your chosen TLS endpoint and its narrowly scoped firewall rule explicitly.
exit /b 2
