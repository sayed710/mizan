<#
.SYNOPSIS
  Signs Egyptian e-invoices for Mizan with the company's e-seal USB token (CAdES-BES, as ETA asks).

.DESCRIPTION
  Run it on the Windows PC that holds the token and runs the Mizan server, with the token's own driver installed:

    powershell -ExecutionPolicy Bypass -File scripts\eta-signer.ps1 -TaxId 123456789

  then start the server with MIZAN_ETA_SIGNER_URL=http://localhost:18081/sign. Set MIZAN_ETA_SIGNER_TOKEN to the same
  random text for both, so that no other program can ask for a signature. Windows asks for the token PIN; the PIN never
  passes through this script. It answers this computer only, refuses calls made by web pages, and signs nothing but an
  e-invoice.

.PARAMETER TaxId
  Tax registration number the certificate was issued to (its subject carries VATEG-<number>).
.PARAMETER Thumbprint
  Picks one certificate when the company has several valid ones; spaces and colons in it are ignored.
.PARAMETER PfxFile
  A certificate file without a password, for tests only: ETA accepts certificates on a token or an HSM.
#>
param(
  [string]$TaxId,
  [string]$Thumbprint,
  [string]$PfxFile,
  [ValidateRange(1, 65535)][int]$Port = 18081
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$MaxBytes = 1MB # ETA's own limit for a submission
$BodySeconds = 5 # requests are answered one at a time, so an unfinished one may not hold the rest
$MinTokenLength = 16

function Find-SealCertificate {
  if ($PfxFile) { return New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 (Resolve-Path $PfxFile).Path }
  if (-not $TaxId -and -not $Thumbprint) { throw 'Give -TaxId (the company tax registration number) or -Thumbprint.' }
  $now = Get-Date
  # Copied from the Windows certificate window it can carry spaces and an invisible direction mark.
  $wanted = $Thumbprint -replace '[\s:\u200E\u200F]', ''
  if ($Thumbprint -and $wanted -notmatch '^[0-9A-Fa-f]{40}$') { throw '-Thumbprint must be the 40 hexadecimal digits of the certificate thumbprint.' }
  $found = @(Get-ChildItem Cert:\CurrentUser\My | Where-Object {
      $_.HasPrivateKey -and $_.NotBefore -le $now -and $_.NotAfter -ge $now -and
      (-not $wanted -or $_.Thumbprint -eq $wanted) -and
      (-not $TaxId -or $_.Subject -match "VATEG-$([regex]::Escape($TaxId))(\D|$)")
    })
  if ($found.Count -eq 0) { throw 'No valid e-seal certificate matches. Is the USB token plugged in and its driver installed?' }
  if ($found.Count -gt 1) {
    $list = ($found | ForEach-Object { "  $($_.Thumbprint)  until $($_.NotAfter.ToString('yyyy-MM-dd'))  $($_.Subject)" }) -join "`n"
    throw "Several certificates match; choose one with -Thumbprint:`n$list"
  }
  return $found[0]
}

# Detached CMS over the serialized document: content type digestedData and the four signed attributes of ETA's sample.
function Get-CadesSignature([byte[]]$Data, $Certificate) {
  $content = New-Object System.Security.Cryptography.Pkcs.ContentInfo -ArgumentList (New-Object System.Security.Cryptography.Oid '1.2.840.113549.1.7.5'), $Data
  $cms = New-Object System.Security.Cryptography.Pkcs.SignedCms -ArgumentList $content, $true
  $signer = New-Object System.Security.Cryptography.Pkcs.CmsSigner -ArgumentList $Certificate
  $signer.DigestAlgorithm = New-Object System.Security.Cryptography.Oid '2.16.840.1.101.3.4.2.1'
  $signer.IncludeOption = [System.Security.Cryptography.X509Certificates.X509IncludeOption]::EndCertOnly
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $certHash = $sha.ComputeHash($Certificate.RawData) } finally { $sha.Dispose() }
  # signingCertificateV2: SEQUENCE { SEQUENCE { SEQUENCE { OCTET STRING sha256(certificate) } } }
  [byte[]]$essCert = [byte[]](0x30, 0x26, 0x30, 0x24, 0x30, 0x22, 0x04, 0x20) + $certHash
  $essOid = New-Object System.Security.Cryptography.Oid '1.2.840.113549.1.9.16.2.47'
  [void]$signer.SignedAttributes.Add((New-Object System.Security.Cryptography.Pkcs.Pkcs9SigningTime))
  [void]$signer.SignedAttributes.Add((New-Object System.Security.Cryptography.AsnEncodedData -ArgumentList $essOid, $essCert))
  $cms.ComputeSignature($signer, $false)
  return [Convert]::ToBase64String($cms.Encode())
}

# The request body, or $null when it is larger than an e-invoice can be.
function Read-Body($Request) {
  $buffer = New-Object System.IO.MemoryStream
  $chunk = New-Object byte[] 65536
  $tooLarge = $false
  # An oversized body is read to its end but not kept: answering over unread input cuts the connection.
  $deadline = [DateTime]::UtcNow.AddSeconds($BodySeconds)
  while ($true) {
    $pending = $Request.InputStream.ReadAsync($chunk, 0, $chunk.Length)
    $left = [Math]::Max(0, [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds)
    if (-not $pending.Wait($left)) { throw [TimeoutException]"The request body did not arrive within $BodySeconds seconds" }
    $read = $pending.Result
    if ($read -le 0) { break }
    if ($buffer.Length + $read -gt $MaxBytes) { $tooLarge = $true }
    if (-not $tooLarge) { $buffer.Write($chunk, 0, $read) }
  }
  if ($tooLarge) { return $null }
  return , $buffer.ToArray()
}

function Test-Token([string]$Header) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    # Digests are compared, so the time taken says nothing about the token.
    $given, $expected = foreach ($text in $Header, "Bearer $Token") { [Convert]::ToBase64String($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))) }
  } finally { $sha.Dispose() }
  return $given -ceq $expected
}

function Get-Reply($Request, $Certificate) {
  # The address the call came from: Windows picks the listener by the Host header, which any machine can send.
  if (-not [System.Net.IPAddress]::IsLoopback($Request.RemoteEndPoint.Address)) { return 403, 'This computer only' }
  if ($Request.HttpMethod -ne 'POST' -or $Request.Url.AbsolutePath -ne '/sign') { return 404, 'POST /sign only' }
  # Browsers always name the page behind a POST; the Mizan server does not.
  if ($Request.Headers['Origin']) { return 403, 'Web pages may not ask for a signature' }
  if (-not (Test-Token $Request.Headers['Authorization'])) { return 401, 'MIZAN_ETA_SIGNER_TOKEN is missing or different' }
  $body = Read-Body $Request
  if ($null -eq $body) { return 413, 'The document is too large' }
  if (-not [Text.Encoding]::UTF8.GetString($body).StartsWith('"ISSUER"', [StringComparison]::Ordinal)) { return 400, 'Not a serialized e-invoice' }
  try {
    return 200, (Get-CadesSignature $body $Certificate)
  } catch {
    Write-Warning "Signing failed: $($_.Exception.Message)"
    return 500, 'Signing failed; see the signer window'
  }
}

$Token = "$env:MIZAN_ETA_SIGNER_TOKEN".Trim()
if ($Token.Length -lt $MinTokenLength) { throw "Set MIZAN_ETA_SIGNER_TOKEN to a random text of $MinTokenLength characters or more, the same here and for the Mizan server." }
$certificate = Find-SealCertificate
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
$listener.Start()
Write-Host "Signing as $($certificate.Subject)"
Write-Host "MIZAN_ETA_SIGNER_URL=http://localhost:$Port/sign"
try {
  while ($true) {
    $context = $listener.GetContext()
    $answered = $false
    try {
      $status, $text = Get-Reply $context.Request $certificate
      $bytes = [Text.Encoding]::UTF8.GetBytes($text)
      $context.Response.StatusCode = $status
      $context.Response.ContentType = 'text/plain; charset=utf-8'
      $context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
      $answered = $true
    } catch {
      Write-Warning "A request failed: $($_.Exception.Message)" # one broken call must not stop the signer
    } finally {
      # Closing waits for the caller; one that failed or stalled is cut off instead.
      try { if ($answered) { $context.Response.Close() } else { $context.Response.Abort() } } catch { $context.Response.Abort() }
    }
  }
} finally {
  $listener.Close()
}
