# 读电脑上别的程序弹出的确认框（防火墙"是否允许访问网络"、消息框、"是否运行此文件"……）上写了什么、有哪些按钮，
# 以及替用户按其中一个按钮。用 Windows 的界面自动化接口（UI Automation），不移动鼠标、不发键盘。
# 由被控端 host/popups/index.js 调用，说明见 docs/09-approvals.md 第 11 节。
#
# 用法（文字参数用 UTF-8 的 base64 传）：
#   -Action read  -Hwnd <弹窗> [-Children <子窗口句柄,逗号隔开>] [-ProcId <进程号>]
#   -Action press -Hwnd <弹窗> [-Children ...] [-ProcId ...] -Expect <上次读到的 sig> -Index <第几个按钮> -ButtonId <b64> -ButtonName <b64>
#       按之前重新读一遍：内容和上次读到的不一样（sig 对不上）、按钮的名字或编号对不上，都不按
#
# 只读名字，不读输入框里的内容；只按点名要按的那一个按钮，别的（勾选项、"显示更多"）不碰。
#
# 系统的确认框（Shell_SystemDialog）从顶层窗口进去什么都读不到，内容在它的子窗口里（一层 XAML），
# 所以顶层读不到东西时挨个试 Children 里的子窗口。
#
# 输出一行：结果 JSON 的 UTF-8 的 base64。{"ok":true,...} 或 {"ok":false,"code":"gone"|"changed"|"no-uia"|"error"|...}
param(
  [Parameter(Mandatory = $true)][ValidateSet('read', 'press')][string]$Action,
  [Parameter(Mandatory = $true)][long]$Hwnd,
  [string]$Children = '',
  [int]$ProcId = 0,
  [string]$Expect = '',
  [int]$Index = -1,
  [string]$ButtonId = '',
  [string]$ButtonName = '',
  [int]$MaxNodes = 400
)
$ErrorActionPreference = 'Stop'

function Out-Result($obj) {
  $json = $obj | ConvertTo-Json -Compress -Depth 6
  [Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
  exit 0
}

function Decode([string]$b64) {
  if (-not $b64) { return '' }
  return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
}

try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
} catch {
  Out-Result @{ ok = $false; code = 'no-uia' }
}

$AE = [System.Windows.Automation.AutomationElement]
$InvokeP = [System.Windows.Automation.InvokePattern]
$ValueP = [System.Windows.Automation.ValuePattern]

$cr = New-Object System.Windows.Automation.CacheRequest
$cr.TreeScope = [System.Windows.Automation.TreeScope]::Subtree
$cr.TreeFilter = [System.Windows.Automation.Automation]::ControlViewCondition
foreach ($p in @($AE::ControlTypeProperty, $AE::NameProperty, $AE::AutomationIdProperty, $AE::ClassNameProperty, $AE::IsEnabledProperty,
    $AE::IsOffscreenProperty, $AE::IsPasswordProperty, $AE::BoundingRectangleProperty, $AE::FrameworkIdProperty, $ValueP::IsReadOnlyProperty)) {
  $cr.Add($p)
}
$cr.Add($InvokeP::Pattern)
$cr.Add($ValueP::Pattern)

# 标题栏、滚动条里的按钮不是弹窗在问的东西
$SkipTypes = @('TitleBar', 'MenuBar', 'ScrollBar', 'ToolTip', 'Thumb')
# 有这些东西的是"干活的窗口"（文件对话框、设置页……），不是在问问题
$ComplexTypes = @('List', 'Tree', 'Tab', 'DataGrid', 'Table', 'Menu', 'ToolBar', 'Slider', 'Spinner', 'Calendar', 'Document', 'Header', 'TreeItem', 'ListItem', 'TabItem')
# 这些控件自己的文字是它的名字，里面的文字不再另算
$LabelOwners = @('Button', 'SplitButton', 'CheckBox', 'RadioButton', 'Hyperlink', 'ComboBox', 'Edit', 'MenuItem')
$SystemButtonIds = @('Close', 'Minimize', 'Maximize', 'Restore', 'TitleBarCloseButton', 'ExpandoButton')

function Rect-Of($c) {
  $r = $c.BoundingRectangle
  if ($r.IsEmpty -or [double]::IsInfinity($r.Width) -or [double]::IsNaN($r.Width)) { return $null }
  return @{ x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height }
}

function Read-Root([long]$h) {
  $state = @{
    nodes = 0; truncated = $false; texts = (New-Object System.Collections.ArrayList); buttons = (New-Object System.Collections.ArrayList)
    links = (New-Object System.Collections.ArrayList); toggles = (New-Object System.Collections.ArrayList)
    inputs = 0; password = $false; progress = $false; complex = $false; procId = 0
  }
  $el = $AE::FromHandle([IntPtr]$h)
  $state.procId = $el.Current.ProcessId
  $root = $el.GetUpdatedCache($cr)
  $stack = New-Object System.Collections.Stack
  $kids = $root.CachedChildren
  for ($i = $kids.Count - 1; $i -ge 0; $i--) { $stack.Push(@($kids[$i], '')) }
  while ($stack.Count -gt 0) {
    $item = $stack.Pop()
    $node = $item[0]
    $parentType = $item[1]
    if ($state.nodes -ge $MaxNodes) { $state.truncated = $true; break }
    $state.nodes++
    $c = $node.Cached
    $type = $c.ControlType.ProgrammaticName -replace '^ControlType\.', ''
    if ($SkipTypes -contains $type) { continue }
    if ($c.IsOffscreen) { continue }
    $name = ([string]$c.Name).Trim()
    $descend = $true
    if ($type -eq 'Text') {
      if ($name -and ($LabelOwners -notcontains $parentType)) { [void]$state.texts.Add(@{ t = $name; r = (Rect-Of $c) }) }
    } elseif ($type -eq 'Button' -or $type -eq 'SplitButton') {
      $descend = $false
      $id = [string]$c.AutomationId
      if ($SystemButtonIds -notcontains $id -and $name) {
        # 像链接一样的按钮（"显示更多"）：按钮和它里面的文字一样大，没有留边。不算弹窗在问的选项
        $linkish = $false
        $r = Rect-Of $c
        foreach ($k in $node.CachedChildren) {
          if (($k.Cached.ControlType.ProgrammaticName -eq 'ControlType.Text') -and $r) {
            $kr = Rect-Of $k.Cached
            if ($kr -and [Math]::Abs($kr.w - $r.w) -le 4 -and [Math]::Abs($kr.h - $r.h) -le 4) { $linkish = $true }
          }
        }
        if ($linkish) {
          [void]$state.links.Add($name)
        } else {
          $pat = $null
          $can = $node.TryGetCachedPattern($InvokeP::Pattern, [ref]$pat)
          [void]$state.buttons.Add(@{ name = $name; id = $id; enabled = [bool]$c.IsEnabled; invoke = [bool]$can; el = $node })
        }
      }
    } elseif ($type -eq 'Hyperlink') {
      $descend = $false
      if ($name) { [void]$state.links.Add($name) }
    } elseif ($type -eq 'Edit') {
      $descend = $false
      $ro = $false
      $vp = $null
      if ($node.TryGetCachedPattern($ValueP::Pattern, [ref]$vp)) { try { $ro = [bool]$vp.Cached.IsReadOnly } catch { $ro = $false } }
      if ($c.IsPassword) { $state.password = $true; $state.inputs++ }
      elseif (-not $ro) { $state.inputs++ }
    } elseif ($type -eq 'ComboBox') {
      $descend = $false
      $state.inputs++
    } elseif ($type -eq 'CheckBox' -or $type -eq 'RadioButton') {
      $descend = $false
      if ($name) { [void]$state.toggles.Add($name) }
    } elseif ($type -eq 'ProgressBar') {
      $descend = $false
      $state.progress = $true
    } elseif ($ComplexTypes -contains $type) {
      $descend = $false
      $state.complex = $true
    }
    if ($descend) {
      $kids = $node.CachedChildren
      for ($i = $kids.Count - 1; $i -ge 0; $i--) { $stack.Push(@($kids[$i], $type)) }
    }
  }
  return $state
}

# 同一行上挨着的几段文字（"发布者" "Node.js"）并成一行
function Rows-Of($texts) {
  $rows = New-Object System.Collections.ArrayList
  $last = $null
  foreach ($t in $texts) {
    $r = $t.r
    if ($last -and $r -and $last.r -and ([Math]::Abs(($r.y + $r.h / 2) - ($last.r.y + $last.r.h / 2)) -le 6) -and ($r.x -ge $last.r.x + $last.r.w - 2)) {
      $rows[$rows.Count - 1] = $rows[$rows.Count - 1] + ' ' + $t.t
      $last = @{ r = @{ x = $last.r.x; y = $last.r.y; w = ($r.x + $r.w - $last.r.x); h = $last.r.h } }
    } else {
      [void]$rows.Add($t.t)
      $last = $t
    }
  }
  return ,$rows
}

function Sig-Of($rows, $buttons, $state) {
  $sep = [string][char]1
  $parts = New-Object System.Collections.ArrayList
  [void]$parts.Add(($rows -join "`n"))
  [void]$parts.Add((($buttons | ForEach-Object { $_.id + [string][char]2 + $_.name + [string][char]2 + $_.enabled }) -join "`n"))
  [void]$parts.Add(('' + $state.inputs + '/' + $state.password + '/' + ($state.toggles -join "`n")))
  $bytes = [Text.Encoding]::UTF8.GetBytes(($parts -join $sep))
  $sha = [System.Security.Cryptography.SHA256]::Create()
  return (($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') }) -join '')
}

try {
  $handles = New-Object System.Collections.ArrayList
  [void]$handles.Add($Hwnd)
  foreach ($s in ($Children -split ',')) { if ($s -match '^\d+$') { [void]$handles.Add([long]$s) } }

  $best = $null
  $bestRoot = 0
  $first = $true
  foreach ($h in $handles) {
    $st = $null
    try { $st = Read-Root $h } catch {
      if ($first) { Out-Result @{ ok = $false; code = 'gone'; message = $_.Exception.Message } }
    }
    if ($first -and $st -and $ProcId -gt 0 -and $st.procId -ne $ProcId) { Out-Result @{ ok = $false; code = 'gone' } }
    $first = $false
    if (-not $st) { continue }
    $weight = $st.texts.Count + $st.buttons.Count + $st.inputs
    if (-not $best -or $weight -gt $bestWeight) { $best = $st; $bestRoot = $h; $bestWeight = $weight }
    # 顶层窗口读到了东西就用它；读不到（系统确认框）才去试子窗口
    if ($h -eq $Hwnd -and $weight -gt 0) { break }
  }
  if (-not $best) { Out-Result @{ ok = $false; code = 'gone' } }

  $rows = Rows-Of $best.texts
  $sig = Sig-Of $rows $best.buttons $best
  $buttonsOut = New-Object System.Collections.ArrayList
  foreach ($b in $best.buttons) { [void]$buttonsOut.Add(@{ name = $b.name; id = $b.id; enabled = $b.enabled; invoke = $b.invoke }) }
  $result = @{
    ok = $true; root = $bestRoot; texts = @($rows); buttons = @($buttonsOut); links = @($best.links); toggles = @($best.toggles)
    inputs = $best.inputs; password = $best.password; progress = $best.progress; complex = $best.complex
    nodes = $best.nodes; truncated = $best.truncated; sig = $sig
  }
  if ($Action -eq 'read') { Out-Result $result }

  # ---- press：内容没变、按钮对得上才按
  if (-not $Expect -or $sig -ne $Expect) { $result.ok = $false; $result.code = 'changed'; Out-Result $result }
  if ($Index -lt 0 -or $Index -ge $best.buttons.Count) { $result.ok = $false; $result.code = 'no-button'; Out-Result $result }
  $b = $best.buttons[$Index]
  if ($b.name -cne (Decode $ButtonName) -or $b.id -cne (Decode $ButtonId)) { $result.ok = $false; $result.code = 'no-button'; Out-Result $result }
  if (-not $b.enabled -or -not $b.invoke) { $result.ok = $false; $result.code = 'disabled'; Out-Result $result }
  $pat = $b.el.GetCachedPattern($InvokeP::Pattern)
  $pat.Invoke()
  Out-Result @{ ok = $true; pressed = $true; sig = $sig }
} catch {
  Out-Result @{ ok = $false; code = 'error'; message = ('' + $_.Exception.Message); line = $_.InvocationInfo.ScriptLineNumber }
}
