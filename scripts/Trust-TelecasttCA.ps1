<#
.SYNOPSIS
  Trusts a Telecastt host's local certificate authority for the current user.

.DESCRIPTION
  Telecastt serves its app and signaling over HTTPS using a local CA that the
  host companion generates once. Each device that opens the app trusts that CA
  once, after which the browser shows no warnings and secure-context APIs
  (screen capture, clipboard, PWA install) work.

  Run with no arguments on the host PC itself. On a secondary PC, pass the
  host's address and it downloads the public CA certificate from it, shows the
  SHA-256 fingerprint, and asks before trusting it. Compare that fingerprint
  with the one the host companion prints at startup.

  Installs into the CurrentUser Root store: no administrator rights needed,
  and Windows shows its own confirmation dialog.

.EXAMPLE
  .\Trust-TelecasttCA.ps1
.EXAMPLE
  .\Trust-TelecasttCA.ps1 -HostAddress 192.168.1.20
#>
[CmdletBinding()]
param(
  [string]$HostAddress,
  [int]$Port = 3001
)
$ErrorActionPreference = 'Stop'

if ($HostAddress) {
  $tmp = Join-Path $env:TEMP 'telecastt-ca.crt'
  # The CA is not trusted yet, so the TLS handshake cannot be validated for this
  # one download. The fingerprint check below is what establishes trust.
  $handler = [System.Net.Http.HttpClientHandler]::new()
  $handler.ServerCertificateCustomValidationCallback = { $true }
  $client = [System.Net.Http.HttpClient]::new($handler)
  try {
    $bytes = $client.GetByteArrayAsync("https://${HostAddress}:${Port}/ca.crt").GetAwaiter().GetResult()
  } finally {
    $client.Dispose()
  }
  [System.IO.File]::WriteAllBytes($tmp, $bytes)
  $caPath = $tmp
} else {
  $base = if ($env:TELECASTT_CERT_DIR) { $env:TELECASTT_CERT_DIR } else { Join-Path $env:APPDATA 'Telecastt\certs' }
  $caPath = Join-Path $base 'ca.crt'
  if (-not (Test-Path $caPath)) {
    throw "No CA found at $caPath. Start the host companion (cd backend; npm start) once to create it."
  }
}

$cert = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($caPath)
$sha = [System.Security.Cryptography.SHA256]::Create()
$fp = ($sha.ComputeHash($cert.RawData) | ForEach-Object { $_.ToString('X2') }) -join ':'

Write-Host "Subject:     $($cert.Subject)"
Write-Host "Fingerprint: $fp"
Write-Host "Valid until: $($cert.NotAfter)"

if ($HostAddress) {
  $answer = Read-Host 'Does this fingerprint match the one shown on the host? (y/N)'
  if ($answer -notmatch '^[Yy]') { Write-Host 'Not trusted.'; exit 1 }
}

Import-Certificate -FilePath $caPath -CertStoreLocation Cert:\CurrentUser\Root | Out-Null
Write-Host 'Telecastt CA trusted for the current user. Restart your browser.'
