param(
  [string]$NodePath = '',
  [ValidateRange(1, 65535)][int]$Port = $(if ($env:REMOTE_PORT) { [int]$env:REMOTE_PORT } else { 3211 }),
  [string]$DataDirectory = '',
  [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
# Keep the machine-readable CLI protocol independent of the Windows OEM code page.
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }
$resolvedNode = ''
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$elevated = ([System.Security.Principal.WindowsPrincipal]$identity).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
$ruleName = 'NearRemote-' + $identity.User.Value + '-TCP-' + $Port

function Import-NearRemoteWindowsModule([string]$Name, [switch]$Optional) {
  # npm may pass a PowerShell 7 PSModulePath to Windows PowerShell 5.1.
  # Load the Windows modules by absolute path instead of trusting that search path.
  $modulePath = Join-Path $PSHOME ('Modules\' + $Name + '\' + $Name + '.psd1')
  if (-not (Test-Path -LiteralPath $modulePath -PathType Leaf)) {
    $modulePath = Join-Path $env:SystemRoot ('System32\WindowsPowerShell\v1.0\Modules\' + $Name + '\' + $Name + '.psd1')
  }
  if (-not (Test-Path -LiteralPath $modulePath -PathType Leaf)) {
    if ($Optional) { return $false }
    throw "The Windows $Name module was not found."
  }
  Import-Module -Name $modulePath -ErrorAction Stop -WarningAction SilentlyContinue
  return $true
}

function Test-NearRemotePortMatch($Values, [int]$TargetPort) {
  foreach ($value in @($Values)) {
    $text = [string]$value
    if ($text -eq 'Any' -or $text -eq [string]$TargetPort) { return $true }
    if ($text -match '^(\d+)-(\d+)$' -and $TargetPort -ge [int]$Matches[1] -and $TargetPort -le [int]$Matches[2]) { return $true }
  }
  return $false
}

function Get-NearRemoteBlockingRules([string]$Program, [int]$TargetPort) {
  $rules = @(Get-NetFirewallRule -PolicyStore ActiveStore -ErrorAction Stop | Where-Object {
    [string]$_.Enabled -eq 'True' -and [string]$_.Direction -eq 'Inbound' -and
    [string]$_.Action -eq 'Block' -and ([string]$_.Profile -match 'Private|Public|Any') -and $_.Name -ne $ruleName
  })
  foreach ($rule in $rules) {
    $application = $rule | Get-NetFirewallApplicationFilter
    if ($application.Package -and $application.Package -ne 'Any') { continue }
    if ($application.Program -ne 'Any' -and -not [string]::Equals([string]$application.Program, $Program, [StringComparison]::OrdinalIgnoreCase)) { continue }
    $service = $rule | Get-NetFirewallServiceFilter
    if ($service.Service -and $service.Service -ne 'Any') { continue }
    $filter = $rule | Get-NetFirewallPortFilter
    if ([string]$filter.Protocol -notin @('TCP', 'Any', '6', '256') -or -not (Test-NearRemotePortMatch $filter.LocalPort $TargetPort)) { continue }
    $address = $rule | Get-NetFirewallAddressFilter
    [pscustomobject]@{ name=$rule.Name; displayName=$rule.DisplayName; profile=[string]$rule.Profile; remoteAddress=@($address.RemoteAddress) }
  }
}

function Test-NearRemoteManagedRule($Rule, [string]$Program, [int]$TargetPort) {
  if (-not $Rule -or [string]$Rule.Enabled -ne 'True' -or [string]$Rule.Direction -ne 'Inbound' -or
      [string]$Rule.Action -ne 'Allow' -or [int]$Rule.Profile -ne 6 -or $Rule.Group -ne 'NearRemote') { return $false }
  $application = $Rule | Get-NetFirewallApplicationFilter
  $filter = $Rule | Get-NetFirewallPortFilter
  $address = $Rule | Get-NetFirewallAddressFilter
  $service = $Rule | Get-NetFirewallServiceFilter
  return ([string]::Equals([string]$application.Program, $Program, [StringComparison]::OrdinalIgnoreCase) -and
    (-not $application.Package -or $application.Package -eq 'Any') -and
    (-not $service.Service -or $service.Service -eq 'Any') -and
    [string]$filter.Protocol -in @('TCP', '6') -and @($filter.LocalPort).Count -eq 1 -and
    [string]$filter.LocalPort -eq [string]$TargetPort -and [string]$filter.RemotePort -eq 'Any' -and
    @($address.RemoteAddress).Count -eq 1 -and [string]$address.RemoteAddress -eq 'LocalSubnet' -and
    [string]$address.LocalAddress -eq 'Any')
}

function Get-NearRemoteNetworkState([string]$Program, [int]$TargetPort) {
  $managed = @(Get-NetFirewallRule -PolicyStore ActiveStore -ErrorAction Stop | Where-Object { $_.Name -eq $ruleName })
  $ruleConfigured = $managed.Count -eq 1 -and (Test-NearRemoteManagedRule $managed[0] $Program $TargetPort)
  $blocking = @(Get-NearRemoteBlockingRules $Program $TargetPort)
  $configured = $ruleConfigured -and $blocking.Count -eq 0
  $profilesKnown = $false
  $blocksInbound = $true
  $activeProfiles = @()
  try {
    if (Import-NearRemoteWindowsModule 'NetConnection' -Optional) {
      $connections = @(Get-NetConnectionProfile -ErrorAction Stop)
      $firewallProfiles = @(Get-NetFirewallProfile -PolicyStore ActiveStore -ErrorAction Stop)
      $blocksInbound = $false
      foreach ($connection in $connections) {
        $category = [string]$connection.NetworkCategory
        if ($category -notin @('Private', 'Public')) { continue }
        $profile = $firewallProfiles | Where-Object { [string]$_.Name -eq $category } | Select-Object -First 1
        if (-not $profile) { throw 'The active network firewall profile could not be read.' }
        $blocked = [string]$profile.Enabled -eq 'True' -and [string]$profile.DefaultInboundAction -eq 'Block'
        $activeProfiles += [pscustomobject]@{ name=$category; interfaceAlias=$connection.InterfaceAlias; enabled=([string]$profile.Enabled -eq 'True'); blocksInbound=$blocked }
        if ($blocked) { $blocksInbound = $true }
      }
      # Without a matching Public/Private interface, leave the result conservative.
      $profilesKnown = $activeProfiles.Count -gt 0
    }
  } catch { $profilesKnown = $false }
  $needsRepair = -not $configured -and (-not $profilesKnown -or $blocksInbound)
  return [pscustomobject]@{
    configured=$configured; needsRepair=$needsRepair; program=$Program; port=$TargetPort;
    elevated=$elevated; ruleName=$ruleName; ruleConfigured=$ruleConfigured;
    blockingRules=$blocking; activeProfiles=$activeProfiles
  }
}

try {
  [void](Import-NearRemoteWindowsModule 'CimCmdlets')
  [void](Import-NearRemoteWindowsModule 'NetSecurity')
  . (Join-Path $PSScriptRoot 'launcher-common.ps1')
  $projectDirectory = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
  $DataDirectory = Get-NearRemoteDataDirectory $DataDirectory
  $running = Get-NearRemoteLocalStatus -Port $Port
  if ($running) {
    # A new EXE can reuse an older extracted runtime. Allow the actual service,
    # after checking the same user, command line and persisted computer identity.
    if (-not (Test-Path -LiteralPath (Join-Path $DataDirectory 'server-id.json') -PathType Leaf)) {
      throw 'The authorization directory does not contain the running NearRemote computer identity. No firewall rule was changed.'
    }
    $instance = Assert-NearRemoteRunningInstance -Status $running -DataDirectory $DataDirectory
    $process = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $instance.ProcessId) -ErrorAction Stop
    $NodePath = [string]$process.ExecutablePath
    if (-not $NodePath) { $NodePath = [string](Get-Process -Id $instance.ProcessId -ErrorAction Stop).Path }
    if (-not $NodePath) { throw 'The executable path of the verified NearRemote service could not be read.' }
  } elseif (-not $NodePath) {
    $bundledNode = Join-Path $projectDirectory 'runtime\node.exe'
    if (Test-Path -LiteralPath $bundledNode -PathType Leaf) { $NodePath = $bundledNode }
    else { $NodePath = (Get-Command node.exe -ErrorAction Stop).Source }
  }
  if (-not [System.IO.Path]::IsPathRooted($NodePath) -or $NodePath -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+\\)') {
    throw 'The Node.js executable path must be absolute.'
  }
  $resolvedNode = [System.IO.Path]::GetFullPath($NodePath)
  if (-not [string]::Equals([System.IO.Path]::GetFileName($resolvedNode), 'node.exe', [StringComparison]::OrdinalIgnoreCase) -or
      -not (Test-Path -LiteralPath $resolvedNode -PathType Leaf)) { throw 'A valid node.exe executable is required. No firewall rule was changed.' }

  $state = Get-NearRemoteNetworkState $resolvedNode $Port
  if ($CheckOnly) { $state | ConvertTo-Json -Depth 6; exit 0 }
  if (-not $elevated) { throw 'Administrator approval is required to repair NearRemote network access. Run NearRemote.exe --repair-network and approve the Windows UAC prompt.' }
  if ($state.blockingRules.Count -gt 0) {
    throw ('An existing inbound Block rule may prevent NearRemote access: ' + (($state.blockingRules | ForEach-Object displayName) -join ', ') + '. No existing Block rule or firewall setting was changed.')
  }
  $existing = @(Get-NetFirewallRule -PolicyStore PersistentStore -ErrorAction Stop | Where-Object { $_.Name -eq $ruleName })
  if ($existing.Count -gt 1 -or ($existing.Count -eq 1 -and $existing[0].Group -ne 'NearRemote')) {
    throw 'The reserved NearRemote firewall rule name is already used by another rule. No rule was changed.'
  }
  $scope = @{
    PolicyStore='PersistentStore'; Enabled='True'; Direction='Inbound'; Action='Allow';
    Profile=@('Private', 'Public'); Protocol='TCP'; LocalPort=$Port; RemotePort='Any';
    Program=$resolvedNode; LocalAddress='Any'; RemoteAddress='LocalSubnet';
    EdgeTraversalPolicy='Block'; InterfaceType='Any'; InterfaceAlias='Any';
    Service='Any'; Authentication='NotRequired'; Encryption='NotRequired'; OverrideBlockRules=$false
  }
  if ($existing.Count -eq 1) {
    Set-NetFirewallRule -Name $ruleName -NewDisplayName ('NearRemote LAN (TCP ' + $Port + ')') @scope | Out-Null
  } else {
    New-NetFirewallRule -Name $ruleName -DisplayName ('NearRemote LAN (TCP ' + $Port + ')') -Group 'NearRemote' @scope | Out-Null
  }
  $state = Get-NearRemoteNetworkState $resolvedNode $Port
  if (-not $state.configured) { throw 'The NearRemote firewall rule was written but is not effective. Check Windows firewall policy; no other rules or settings were changed.' }
  $state | ConvertTo-Json -Depth 6
  exit 0
} catch {
  if ($CheckOnly) {
    [pscustomobject]@{ configured=$false; needsRepair=$true; program=$resolvedNode; port=$Port; elevated=$elevated; ruleName=$ruleName; error=$_.Exception.Message } | ConvertTo-Json -Depth 4
  } else { Write-Error -Message $_.Exception.Message -ErrorAction Continue }
  exit 1
}
