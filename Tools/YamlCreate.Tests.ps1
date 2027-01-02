Describe 'YamlCreate startup under strict mode' {
    BeforeAll {
        $scriptPath = Join-Path $PSScriptRoot 'YamlCreate.ps1'

        # These commands need not be installed on the test machine.
        function ConvertFrom-Yaml { $preferences }
        function Get-AppxPackage { $appInstaller }
        function winget { $clientVersion }

        function Invoke-YamlCreateStartup {
            $oldLocalAppData = $env:LOCALAPPDATA
            $oldHome = $env:HOME
            $oldTemp = $env:TEMP
            $oldModulePath = $env:PSModulePath
            $oldCulture = [Threading.Thread]::CurrentThread.CurrentCulture
            $oldUICulture = [Threading.Thread]::CurrentThread.CurrentUICulture
            $env:LOCALAPPDATA = $TestDrive
            $env:HOME = $TestDrive
            Set-StrictMode -Version Latest
            $ErrorActionPreference = 'Stop'
            try {
                & $scriptPath -Mode 1
            } catch {
                if ($_.Exception.GetBaseException().Message -ne 'Reached schema request') { throw }
            } finally {
                $env:LOCALAPPDATA = $oldLocalAppData
                $env:HOME = $oldHome
                $env:TEMP = $oldTemp
                $env:PSModulePath = $oldModulePath
                [Threading.Thread]::CurrentThread.CurrentCulture = $oldCulture
                [Threading.Thread]::CurrentThread.CurrentUICulture = $oldUICulture
            }
        }
    }

    BeforeEach {
        $script:preferences = $null
        $script:clientVersion = $null
        $script:appInstaller = [pscustomobject]@{ Version = '1.2.3.0' }
        $script:observed = @{}
        Mock Get-PackageProvider { [pscustomobject]@{ Name = 'NuGet'; Version = [version]'2.8.5.208' } }
        Mock Get-Module { $true } -ParameterFilter { $Name -match '^(powershell-yaml|MSI|NtObjectManager)$' }
        Mock Import-Module {} -ParameterFilter { $Name -eq 'YamlCreate' }
        Mock Get-Command { $Name -eq 'winget' -and $clientVersion } -ParameterFilter { $Name -match '^(git|winget)$' }
        Mock Install-Module { throw 'Unexpected module installation' }
        # Stop at the first schema request, before any network or interactive input.
        Mock Invoke-WebRequest {
            $observed.UserAgent = $backupUserAgent
            $observed.SchemaVersion = $ManifestVersion
            $observed.Prerelease = $UsesPrerelease
            throw 'Reached schema request'
        }
    }

    It 'uses the fallback client version with a comment-only settings file' {
        Invoke-YamlCreateStartup
        $observed.UserAgent | Should -Match 'WindowsPackageManager/1\.0\.0 '
        $observed.Prerelease | Should -BeFalse
    }

    It 'handles an absent App Installer package and empty settings' {
        $script:preferences = @{}
        $script:appInstaller = $null
        Invoke-YamlCreateStartup
        $observed.UserAgent | Should -Be 'winget-cli WindowsPackageManager/1.0.0'
    }

    It 'accepts developer options without an override and keeps the WinGet version' {
        $script:preferences = @{ EnableDeveloperOptions = $true }
        $script:clientVersion = 'v1.2.3-preview'
        Invoke-YamlCreateStartup
        $observed.UserAgent | Should -Match 'WindowsPackageManager/1\.2\.3-preview '
        $observed.Prerelease | Should -BeFalse
    }

    It 'honors an explicit schema override when developer options are enabled' {
        $script:preferences = @{ EnableDeveloperOptions = $true; OverrideManifestVersion = '9.0.0' }
        Invoke-YamlCreateStartup
        $observed.SchemaVersion | Should -Be '9.0.0'
        $observed.Prerelease | Should -BeTrue
    }
}

Describe 'YamlCreate missing version retry' {
    BeforeAll {
        # Exercise the retry loop without downloading schemas or running the interactive menu.
        $scriptPath = Join-Path $PSScriptRoot 'YamlCreate.ps1'
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$null, [ref]$null)
        $retry = $ast.Find({
            param($node)
            $node -is [System.Management.Automation.Language.WhileStatementAst] -and
                $node.Condition.Extent.Text -match '\$OldManifests\b'
        }, $false)
        $script:retryLoop = [scriptblock]::Create($retry.Extent.Text)
        filter TrimString { $_.Trim() }
    }

    It 'uses the replacement version in the <folder> folder' -ForEach @(
        @{ folder = 'manifests' }
        @{ folder = 'fonts' }
    ) {
        Set-StrictMode -Version Latest
        $PackageIdentifier = "Test.$folder"
        $script:AppFolder = Join-Path $TestDrive "manifests\$PackageIdentifier\1.0"
        $script:FontFolder = Join-Path $TestDrive "fonts\$PackageIdentifier\1.0"
        $script:OldManifests = @()
        $script:LastVersion = $null
        $expected = Join-Path $TestDrive "$folder\$PackageIdentifier\2.0"
        New-Item -ItemType Directory -Path $expected -Force | Out-Null
        New-Item -ItemType File -Path "$expected\$PackageIdentifier.yaml" | Out-Null
        Mock Read-Host {
            if ($LastVersion) { throw 'Unexpected second version prompt' }
            '2.0'
        }

        & $script:retryLoop

        $script:AppFolder | Should -Be $expected
        $script:PackageVersion | Should -Be '2.0'
        $script:OldManifests.FullName | Should -Be "$expected\$PackageIdentifier.yaml"
    }
}
