$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root 'Linger'
$output = Join-Path $root 'Linger.zip'
$manifest = Get-Content -Raw -Encoding UTF8 (Join-Path $source 'manifest.json') | ConvertFrom-Json
$files = @('manifest.json','worker.js','controller.js','plan.js','guard.html','guard.js',
           'options.html','options.js','style.css','icons/16.png','icons/32.png','icons/48.png','icons/128.png')
$refs = @($manifest.background.service_worker, $manifest.options_ui.page)
foreach ($size in 16,32,48,128) {
    $path = $manifest.icons."$size"
    $refs += $path
    $png = [System.IO.File]::ReadAllBytes((Join-Path $source $path))
    if ([BitConverter]::ToString($png,0,8) -ne '89-50-4E-47-0D-0A-1A-0A' -or
        [BitConverter]::ToString($png,16,8) -ne ('00-00-00-{0:X2}-00-00-00-{0:X2}' -f $size)) {
        throw "Invalid PNG size: $path"
    }
}
foreach ($file in $files) {
    $path = Join-Path $source $file
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Missing $file" }
    if ($file.EndsWith('.html') -or $file.EndsWith('.js')) {
        $content = Get-Content -LiteralPath $path -Raw -Encoding UTF8
        foreach ($match in [regex]::Matches($content, '(?:src=|href=|from |getURL\()["''](?:\./)?([^"'']+)')) {
            $refs += $match.Groups[1].Value
        }
    }
}
foreach ($ref in $refs) {
    if ($ref -cnotin $files) { throw "Unpackaged reference: $ref" }
}
$temp = Join-Path $root ("Linger-" + [guid]::NewGuid() + ".zip")
$archive = [System.IO.Compression.ZipFile]::Open($temp, 'Create')
try {
    foreach ($name in $files) {
        [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,(Join-Path $source $name),$name)
    }
} finally { $archive.Dispose() }

$archive = [System.IO.Compression.ZipFile]::OpenRead($temp)
try {
    if ($archive.Entries.Count -ne $files.Count) { throw 'Wrong entry count' }
    foreach ($name in $files) {
        $stream = $archive.GetEntry($name).Open()
        try {
            $actual = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash
            $expected = (Get-FileHash -LiteralPath (Join-Path $source $name) -Algorithm SHA256).Hash
            if ($actual -ne $expected) { throw "Hash mismatch: $name" }
        } finally { $stream.Dispose() }
    }
} finally { $archive.Dispose() }
Move-Item -LiteralPath $temp -Destination $output -Force
Write-Output "Verified $($files.Count) files, $($refs.Count) references, 4 icon sizes."
Get-FileHash -LiteralPath $output
