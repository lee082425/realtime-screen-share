# Collects network state and writes it as UTF-8 JSON.
# IMPORTANT: this file must stay PURE ASCII.
# Windows PowerShell 5.1 reads .ps1 files using the ANSI codepage, so any non-ASCII
# literal here gets mangled - and some corrupted bytes break quote parsing outright.
# All Chinese text lives in the Node side (net-diagnose.mjs), which handles UTF-8 natively.
$ErrorActionPreference = 'SilentlyContinue'

# NOTE: no netsh calls in this file on purpose.
# PowerShell mangles the encoding of native command output (Chinese SSIDs turn into
# mojibake no matter what OutputEncoding is set to). net-diagnose.mjs calls netsh
# directly instead, where the bytes can be decoded correctly.

$data = [ordered]@{}

# --- connection profiles (network name + whether Windows thinks it has internet) ---
$data.profiles = @(Get-NetConnectionProfile | ForEach-Object {
  [ordered]@{ name = $_.Name; connectivity = "$($_.IPv4Connectivity)" }
})

# --- adapter status: needed to tell the ACTIVE connection apart from idle adapters.
# --- Idle adapters keep stale 169.254.x.x addresses around, and counting those as
# --- "DHCP failed" produces exactly the wrong diagnosis when the real connection is fine.
$data.adapters = @(Get-NetAdapter | ForEach-Object {
  [ordered]@{ name = $_.Name; status = "$($_.Status)" }
})

# --- IPv4 addresses ---
$data.addresses = @(Get-NetIPAddress -AddressFamily IPv4 |
  Where-Object { $_.InterfaceAlias -notmatch 'Loopback' } |
  ForEach-Object {
    [ordered]@{
      iface        = $_.InterfaceAlias
      ip           = $_.IPAddress
      prefixLength = $_.PrefixLength
      origin       = "$($_.PrefixOrigin)"
    }
  })

# --- default routes ---
$data.routes = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' | ForEach-Object {
  [ordered]@{ nextHop = $_.NextHop; iface = $_.InterfaceAlias; metric = $_.RouteMetric }
})

# --- DNS servers ---
$data.dns = @(Get-DnsClientServerAddress -AddressFamily IPv4 |
  Where-Object { $_.ServerAddresses.Count -gt 0 } |
  ForEach-Object { [ordered]@{ iface = $_.InterfaceAlias; servers = @($_.ServerAddresses) } })

# --- connectivity probes ---
$gw = ($data.routes | Select-Object -First 1).nextHop
$data.ping = [ordered]@{
  gateway     = if ($gw) { [bool](Test-Connection -ComputerName $gw -Count 2 -Quiet) } else { $null }
  gatewayAddr = $gw
  # 223.5.5.5 is AliDNS - a plain IP so this test does not depend on DNS at all
  publicIp    = [bool](Test-Connection -ComputerName 223.5.5.5 -Count 2 -Quiet)
}

# --- DNS resolution ---
try {
  $d = Resolve-DnsName www.baidu.com -QuickTimeout -ErrorAction Stop
  $ip = ($d | Where-Object { $_.IPAddress } | Select-Object -First 1).IPAddress
  $data.dnsResolve = [ordered]@{ ok = [bool]$ip; ip = "$ip"; error = '' }
} catch {
  $data.dnsResolve = [ordered]@{ ok = $false; ip = ''; error = "$($_.Exception.Message)" }
}

$json = $data | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText($args[0], $json, [System.Text.Encoding]::UTF8)
