param(
  [string]$OutputPath = '',
  [string]$NodePath = '',
  [string]$NodeLicensePath = ''
)

$ErrorActionPreference = 'Stop'
function Get-NearRemoteFileHash([string]$Path) {
  $stream = [System.IO.File]::OpenRead($Path)
  $algorithm = [System.Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
  finally { $algorithm.Dispose(); $stream.Dispose() }
}
$projectDirectory = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if (-not $OutputPath) { $OutputPath = Join-Path (Split-Path $projectDirectory -Parent) 'NearRemote.exe' }
$OutputPath = [System.IO.Path]::GetFullPath($OutputPath)
if ([System.IO.Path]::GetExtension($OutputPath) -ne '.exe') { throw 'The output file must have the .exe extension.' }
$outputDirectory = Split-Path $OutputPath -Parent
if (-not (Test-Path -LiteralPath $outputDirectory -PathType Container)) { throw 'The output directory does not exist.' }
if (-not $NodePath) { $NodePath = (Get-Command node.exe -ErrorAction Stop).Source }
$NodePath = [System.IO.Path]::GetFullPath($NodePath)
$node = (& $NodePath -p 'JSON.stringify({ version: process.version, arch: process.arch, platform: process.platform })') | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $node.platform -ne 'win32' -or $node.arch -ne 'x64' -or $node.version -notmatch '^v(\d+)\.\d+\.\d+$' -or [int]$Matches[1] -lt 20) { throw 'An official Windows x64 Node.js 20+ runtime is required.' }
$framework = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319'
$compiler = Join-Path $framework 'csc.exe'
if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'The Windows .NET Framework C# compiler was not found.' }
$package = Get-Content -LiteralPath (Join-Path $projectDirectory 'package.json') -Raw | ConvertFrom-Json
$version = [string]$package.version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'A numeric application version is required.' }
$source = Join-Path $PSScriptRoot 'windows-exe-launcher.cs'
$icon = Join-Path $PSScriptRoot 'nearremote.ico'
if (-not (Test-Path -LiteralPath $icon -PathType Leaf)) { throw 'The Windows application icon is missing: scripts/nearremote.ico' }
$files = @('server.js', 'video-stream.js', 'windows-control.ps1', 'package.json', 'README.md',
  'scripts/start-background.ps1', 'scripts/stop-background.ps1', 'scripts/launcher-common.ps1', 'scripts/repair-network.ps1',
  'public/index.html', 'public/app.js', 'public/styles.css', 'public/host.html', 'public/host.js', 'public/host.css',
  'public/theme.js', 'public/theme.css', 'public/host-qr.js', 'public/favicon.svg', 'public/alpine-night.jpg',
  'tools/ffmpeg.exe', 'tools/FFmpeg-LICENSE.txt', 'tools/FFmpeg-SOURCE.txt')
foreach ($relative in $files) {
  if (-not (Test-Path -LiteralPath (Join-Path $projectDirectory $relative) -PathType Leaf)) { throw "Required application file is missing: $relative" }
}

$buildRoot = Join-Path $projectDirectory 'build'
New-Item -ItemType Directory -Path $buildRoot -Force | Out-Null
$build = Join-Path $buildRoot ('exe-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $build -Force | Out-Null
try {
  # Verify the bundled runtime against its exact upstream release, not a moving latest tag.
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $release = 'https://nodejs.org/download/release/' + $node.version
  $checksums = (Invoke-WebRequest -Uri ($release + '/SHASUMS256.txt') -UseBasicParsing).Content
  $checksum = [regex]::Match($checksums, '(?m)^([a-fA-F0-9]{64})\s+win-x64/node\.exe\s*$')
  if (-not $checksum.Success -or (Get-NearRemoteFileHash $NodePath) -ne $checksum.Groups[1].Value) { throw 'The local Node.js binary does not match the official release SHA-256.' }
  $license = Join-Path $build 'Node-LICENSE.txt'
  if ($NodeLicensePath) { Copy-Item -LiteralPath $NodeLicensePath -Destination $license }
  else { Invoke-WebRequest -Uri ('https://raw.githubusercontent.com/nodejs/node/' + $node.version + '/LICENSE') -UseBasicParsing -OutFile $license }
  if ((Get-Item -LiteralPath $license).Length -lt 1000 -or (Get-Content -LiteralPath $license -TotalCount 1) -notmatch 'Node.js is licensed') { throw 'The complete Node.js license was not obtained.' }
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  $nodeSource = Join-Path $build 'Node-SOURCE.txt'
  [System.IO.File]::WriteAllText($nodeSource, ("Node.js {0}, Windows x64`nBinary: {1}/win-x64/node.exe`nSHA-256: {2}`nSource: {1}/node-{0}.tar.gz`nLicense: Node-LICENSE.txt`n" -f $node.version, $release, $checksum.Groups[1].Value), $utf8)

  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $entries = @()
  foreach ($relative in ($files | Sort-Object -Unique)) { $entries += [pscustomobject]@{ Path=$relative.Replace('\', '/'); Source=(Join-Path $projectDirectory $relative) } }
  $entries += [pscustomobject]@{ Path='runtime/node.exe'; Source=$NodePath }
  $entries += [pscustomobject]@{ Path='runtime/Node-LICENSE.txt'; Source=$license }
  $entries += [pscustomobject]@{ Path='runtime/Node-SOURCE.txt'; Source=$nodeSource }
  $manifest = ''
  foreach ($entry in $entries) { $manifest += (Get-NearRemoteFileHash $entry.Source) + "`t" + (Get-Item -LiteralPath $entry.Source).Length + "`t" + $entry.Path + "`n" }
  $manifestPath = Join-Path $build 'bundle-manifest.txt'
  [System.IO.File]::WriteAllText($manifestPath, $manifest, $utf8)
  $entries += [pscustomobject]@{ Path='bundle-manifest.txt'; Source=$manifestPath }
  $payload = Join-Path $build 'payload.zip'
  $archive = [System.IO.Compression.ZipFile]::Open($payload, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($entry in $entries) {
      $zipEntry = $archive.CreateEntry($entry.Path, [System.IO.Compression.CompressionLevel]::Optimal)
      # Stable timestamps keep identical inputs in a stable runtime directory on rebuild.
      $zipEntry.LastWriteTime = [DateTimeOffset]::new(2020, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
      $inputStream = [System.IO.File]::OpenRead($entry.Source)
      try {
        $outputStream = $zipEntry.Open()
        try { $inputStream.CopyTo($outputStream) } finally { $outputStream.Dispose() }
      } finally { $inputStream.Dispose() }
    }
  } finally { $archive.Dispose() }
  $payloadHash = Get-NearRemoteFileHash $payload
  $generatedSource = Join-Path $build 'NearRemote.cs'
  $code = [System.IO.File]::ReadAllText($source).Replace('@@PAYLOAD_SHA256@@', $payloadHash).Replace('@@APP_VERSION@@', $version).Replace('@@ASSEMBLY_VERSION@@', ($version + '.0')).Replace('@@NODE_VERSION@@', [string]$node.version)
  [System.IO.File]::WriteAllText($generatedSource, $code, $utf8)
  $temporaryExe = Join-Path $build 'NearRemote.exe'
  $compilerArgs = @(
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+', "/out:$temporaryExe", "/win32icon:$icon",
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.IO.Compression.dll', '/reference:System.IO.Compression.FileSystem.dll',
    "/resource:$payload,NearRemote.Payload.zip", "/resource:$manifestPath,NearRemote.Manifest.txt", $generatedSource
  )
  & $compiler @compilerArgs
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $temporaryExe)) { throw 'The Windows executable build failed.' }
  Move-Item -LiteralPath $temporaryExe -Destination $OutputPath -Force
  $exeHash = Get-NearRemoteFileHash $OutputPath
  [System.IO.File]::WriteAllText(($OutputPath + '.sha256'), ($exeHash + '  ' + [System.IO.Path]::GetFileName($OutputPath) + "`n"), $utf8)
  [pscustomobject]@{ Executable=$OutputPath; SizeMB=[Math]::Round((Get-Item -LiteralPath $OutputPath).Length/1MB, 1); NodeVersion=$node.version; Files=$entries.Count; SHA256=$exeHash } | ConvertTo-Json
} finally {
  $resolvedBuild = [System.IO.Path]::GetFullPath($build)
  if (-not $resolvedBuild.StartsWith([System.IO.Path]::GetFullPath($buildRoot) + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) { throw 'Refusing to clean a build directory outside the project build root.' }
  if (Test-Path -LiteralPath $resolvedBuild -PathType Container) { Remove-Item -LiteralPath $resolvedBuild -Recurse -Force }
}
