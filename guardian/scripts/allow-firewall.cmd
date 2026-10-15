@echo off
netsh advfirewall firewall add rule name="Guardian GAP bus" dir=in action=allow protocol=TCP localport=9500
echo Firewall rule added for TCP port 9500.
