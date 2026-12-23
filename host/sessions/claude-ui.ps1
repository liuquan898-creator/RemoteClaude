# 替用户在 Claude 桌面端里点菜单：把会话开成单独窗口、在新窗口里新建会话、选环境、检查窗口内容、关窗口。
# 用 Windows 的界面自动化接口（UI Automation）按名字找按钮和菜单项并按下去，不移动鼠标、不发键盘。
# 由被控端 host/sessions/index.js 调用，说明见 docs/07-claude-sessions.md。
#
# 用法（文字参数用 UTF-8 的 base64 传，免得引号、开头的 - 之类被命令行误解）：
#   -Action popout   -Hwnd <主窗口> -Title <会话标题b64>   主窗口正显示这个会话时，按"更多选项 > 打开方式 > 新建窗口"
#   -Action newwin   -Hwnd <主窗口>                         按"菜单 > 文件 > 新建窗口"（Claude 18.57950 起），
#                    旧版是"菜单 > 文件 > 在新窗口中新建会话"；两种都认，有旧的那项先按旧的
#   -Action pickenv  -Hwnd <新会话窗口> -EnvName <环境名b64> [-TimeoutMs <毫秒>]
#                    在新会话的输入框下选环境；TimeoutMs 是等环境按钮出来最多多久（被控端给 20 秒，不给是 10 秒）。
#                    成功时带 how（select / invoke，怎么按的选项）、scope（menu / window，在下拉里还是整个窗口里找的）、
#                    level（menu / submenu：在下拉第一层搜到的，还是在"环境"子菜单里找到的）、
#                    chip（开始时入口按钮叫什么，UTF-8 的 base64）、chipKind（env / folder / repo，见 Get-ChipKind）、
#                    选了两次才选上时带 picks:2 和 chip1（第一次选完入口叫什么）；
#                    没等到环境按钮时带回当时窗口里的情况（Add-EnvButtonInfo），展开下拉以后失败时带回下拉里的选项（seen，
#                    子菜单开着时还有 subSeen）和入口最后叫什么（chipNow），并把下拉收起来，收不掉时带 menuLeft:true
#   -Action sidebar  -Hwnd <新会话窗口> [-TimeoutMs <毫秒>]
#                    侧边栏展开着（标题栏左边是"隐藏侧边栏"）就收起来一次，回 collapsed:true；本来就收着回 already:true
#   -Action checkdoc -Hwnd <会话窗口> -Title <会话标题b64> [-SettleMs <毫秒>]
#                    等窗口里的页面真的显示这个会话（页面标题对上）；页面停在别的会话上超过 SettleMs 就不等了
#   -Action newenv   -Hwnd <新会话窗口> -Folder <目录b64> -EnvName <环境名b64> [-Trust 1]
#                    在新会话的环境菜单里按"新建环境"，选文件夹、填名字、按"创建环境"；
#                    Claude 问"信任此工作区？"时，Trust 为 1 就按"信任工作区"，否则留给用户（回 trustPending）
#   -Action close    -Hwnd <会话窗口>                       按窗口自己的"关闭"
#   -Action dialog   -Hwnd <会话窗口> -Choice allow|deny|always [-Expect <网站名b64>] [-Probe 1]
#                    按会话里桌面端自己弹的确认框（"允许 Claude 在 xxx 上执行 JavaScript？"）的"允许一次""拒绝"，
#                    或者第一次打开网站的那种框上的"始终允许"；
#                    给了 Expect 就先核对框里的文字带这个网站名，对不上不按；Probe 为 1 时只找只核对、不按
#   -Action sidecard -Hwnd <会话窗口> -Title <卡片标题b64> -Choice start|here|dismiss [-Probe 1]
#                    按会话里"建议的任务"卡片（Claude 提议新开一个会话）上的"开始会话""在此处操作"或忽略（右上角的叉），
#                    按卡片标题认是哪一张；Probe 为 1 时只找不按
#
# 输出一行 JSON（只含英文，中文用 UTF-8 的 base64）：{"ok":true,...} 或 {"ok":false,"code":"ui-missing","step":"..."}
# popout、newwin 在菜单里半路失败时，结果里带 seen（当时屏幕上的菜单项名字，UTF-8 的 base64，最长 300 字），
# 并且先把打开的菜单收起来再返回；收不掉时带 menuLeft:true。
# popout 卡在第一步"更多选项"时还带回主窗口当时的情况（Add-PopoutInfo：找了几轮、名字对得上的按钮在不在屏幕上、
# 标题栏一带的按钮、页面标题、窗口标题、位置、状态、在不在最前面、最后一次出错的说明），被控端写进日志
param(
  [Parameter(Mandatory = $true)][ValidateSet('popout', 'newwin', 'pickenv', 'newenv', 'checkdoc', 'close', 'dialog', 'sidebar', 'sidecard')][string]$Action,
  [Parameter(Mandatory = $true)][long]$Hwnd,
  [string]$Title = '',
  [string]$EnvName = '',
  [string]$Folder = '',
  [int]$Trust = 0,
  [string]$Choice = '',
  [string]$Expect = '',
  [int]$Probe = 0,
  [int]$TimeoutMs = 10000,
  [int]$SettleMs = 6000
)
$ErrorActionPreference = 'Stop'

function Out-Result($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
  exit 0
}

function Decode([string]$b64) {
  if (-not $b64) { return '' }
  return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
}

function Encode([string]$s) {
  return [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s))
}

try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
} catch {
  Out-Result @{ ok = $false; code = 'no-uia' }
}

$AE = [System.Windows.Automation.AutomationElement]
$Scope = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]

# Claude 界面上的文字，目前认简体中文和英文；Claude 改了文字就在这里补
$L = @{
  moreOptions = @('{0} 的更多选项', 'More options for {0}')
  openIn      = @('打开方式', 'Open in')
  newWindow   = @('新建窗口', 'New window')
  menu        = @('菜单', 'Menu')
  file        = @('文件', 'File')
  # 旧版（18.35363 及以前）"文件"菜单里的那一项
  newInWindow = @('在新窗口中新建会话', 'New Session in New Window')
  # Claude 18.57950.2.0（2026-12-10 自动升级）把上面那项去掉了，换成"新建窗口"，按下去开出的仍是标题为"新会话"的窗口。
  # 菜单项的名字后面带快捷键（"新建窗口 Alt+Ctrl+Shift+N"），按 Test-MenuName 认。
  # 英文是从程序包 app.asar 的文案里查的（键 2vdAD6X8CX，en-US 是 "New Window"，菜单定义里也是这个），没在英文界面上试过。
  # 注意和 popout 的"打开方式 > 新建窗口"（newWindow，英文 New window）同名，两边只在各自打开的菜单里找
  fileNewWindow = @('新建窗口', 'New Window')
  envPrefix   = @('环境：', 'Environment: ')
  # 输入框下面的入口按钮在 Claude 19.39161 里不一定叫"环境：…"（2026-12-20 实测）：新会话沿用上一个会话选的文件夹时叫
  # "文件夹：<文件夹名>"，选了一个带几个 Git 仓库的环境、只把仓库带了进来时叫"仓库：N 个仓库"，这两种右边还有个"运行位置：本地"。
  # 展开以后是同一个下拉。英文是程序包里的文案 "Folder: {value}"、"Repository: {value}"，没在英文界面上试过。
  # "运行位置：…"（英文 "Runs on: {place}"）不是入口，不认
  folderPrefix = @('文件夹：', 'Folder: ')
  repoPrefix   = @('仓库：', 'Repository: ')
  # 几个文件夹时入口叫"<第一个文件夹名> +N，文件夹：<路径>"，按正则认。英文是程序包里的 "{folder} +{count}, folder: {value}"；
  # 中文是照它推的，没在界面上见过（多加文件夹要按 Shift+Enter，实测时没做）
  folderMore   = @('^.+ \+\d+[，,] ?文件夹：', '^.+ \+\d+, folder: ')
  # 新会话窗口标题栏左边的侧边栏按钮：展开着叫"隐藏侧边栏"，收着叫"显示侧边栏"，是展开/收起那种按钮（主窗口里同名的按钮只能调用）。
  # 英文是程序包里的 "Hide sidebar" / "Show sidebar"（菜单里是首字母大写的写法，一起认），没在英文界面上试过
  hideSidebar = @('隐藏侧边栏', 'Hide sidebar', 'Hide Sidebar')
  showSidebar = @('显示侧边栏', 'Show sidebar', 'Show Sidebar')
  # 环境下拉里的搜索框。Claude 19.39161.4.0（2026-12-19 自动升级）改名"搜索文件夹和环境"（下拉里也能搜文件夹了），
  # 英文没在程序包里查到；在下拉里找不到这几个名字时，用下拉里唯一的那个输入框（Find-EnvSearch）
  envSearch   = @('搜索环境', '搜索文件夹和环境', 'Search environments')
  # Claude 19.39161 起下拉第一层只列"最近使用"（环境是 CheckBox），全部环境收进这个子菜单（菜单项，认展开），
  # 子菜单里只列前 3 个，后面是"再显示 N 项"。英文是程序包里的文案（environments、showMore），没在英文界面上试过
  envSubmenu  = @('环境', 'Environments')
  # "再显示 N 项"，按正则认
  envShowMore = @('^再显示 \d+ 项$', '^Show \d+ more$')
  # 新建环境（Claude 6.28899 实测的中文；英文是从程序包的英文文案里挑的，没在英文界面上试过）。
  # 19.39161 起它在"环境"子菜单里，名字后面带一句说明："新建环境 保存文件夹和分支，方便重复使用"
  # （英文文案是 "New environment" 和 "Save folders and a branch to reuse"），所以菜单项按 Test-LeadName 认；
  # 弹出框的标题还是"新建环境"
  newEnv      = @('新建环境', 'New environment')
  folderBox   = @('添加', 'Add')
  chooseDir   = @('选择一个文件夹', 'Choose a folder')
  removeDir   = @('移除 {0}', 'Remove {0}')
  envNameBox  = @('名称', 'Name')
  createEnv   = @('创建环境', 'Create environment')
  trustTitle  = @('信任此工作区？', 'Trust this workspace?')
  trustButton = @('信任工作区', 'Trust workspace')
  close       = @('关闭', 'Close')
  allowOnce   = @('允许一次', 'Allow once')
  moreAllow   = @('更多允许选项', 'More allow options')
  alwaysAllow = @('始终允许', 'Always allow')
  deny        = @('拒绝', 'Deny')
  # "建议的任务"卡片（Claude 19.58133 在真卡片上看的中文；英文和窄卡片上的短文案是从程序包、语言包里查的，没在界面上见过）
  dismissCard = @('忽略建议 {0}', 'Dismiss suggestion {0}')
  startCard   = @('开始会话', '开始', 'Start session', 'Start')
  hereCard    = @('在此处操作', '此处', 'Do it here', 'Here')
}

$win = $null
try { $win = $AE::FromHandle([IntPtr]$Hwnd) } catch {}
if (-not $win) { Out-Result @{ ok = $false; code = 'no-window' } }

function Find-All($ctlType) {
  $cond = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $ctlType)
  return $win.FindAll($Scope::Descendants, $cond)
}

# 菜单项的名字是不是 $n：一模一样，或者是"$n 快捷键"。Claude 18.57950 起菜单项名字后面带快捷键，
# 比如"新建窗口 Alt+Ctrl+Shift+N""设置 Ctrl+逗号"。快捷键只认"一个空格 + 带加号、不带空格的一段"或者 F1~F24，
# 所以"新建窗口"认不成"新建会话 Ctrl+N"，也认不成"新建窗口…"之类别的项。区分大小写（英文 New Window 和 popout 的 New window 不混）
function Test-MenuName([string]$name, [string]$n) {
  if ($name -ceq $n) { return $true }
  return $name -cmatch ('^' + [regex]::Escape($n) + ' (\S+\+\S+|F\d{1,2})$')
}

# 名字是不是 $n，或者是"$n 一句说明"（$n 后面跟一个空格再接别的字）。Claude 19.39161 起环境下拉里的
# "新建环境"菜单项叫"新建环境 保存文件夹和分支，方便重复使用"。区分大小写，"新建环境变量"之类连着写的不算
function Test-LeadName([string]$name, [string]$n) {
  if ($name -ceq $n) { return $true }
  return $name.StartsWith($n + ' ', [StringComparison]::Ordinal)
}

# 名字在候选里、且在屏幕上的元素；有几个时取最靠上的。
# -Accel：按 Test-MenuName 认（名字后面可以带快捷键）；-Lead：按 Test-LeadName 认（名字后面可以带说明）；
# -Root：只在这个元素下面找（默认整个窗口）。
# Claude 的界面边加载边重画，FindAll 拿到的元素可能马上就不在了。PowerShell 5.1 里读这种元素的属性不抛异常：
# 名字是 $null、IsOffscreen 是 False、位置是空的（2026-12-19 用一个关掉的窗口实测）。名字先转成字符串，
# 不然 -Prefix 时对 $null 调 StartsWith 会抛异常、整轮作废；转了以后它名字对不上，自然跳过
function Find-Named($ctlType, [string[]]$names, [switch]$Prefix, [switch]$Accel, [switch]$Lead, $Root = $null) {
  $best = $null
  $bestY = 0
  $all = if ($Root) { $Root.FindAll($Scope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $ctlType))) } else { Find-All $ctlType }
  foreach ($e in $all) {
    $c = $e.Current
    if ($c.IsOffscreen) { continue }
    $name = [string]$c.Name
    $hit = $false
    foreach ($n in $names) {
      if ($Prefix) { if ($name.StartsWith($n)) { $hit = $true } }
      elseif ($Accel) { if (Test-MenuName $name $n) { $hit = $true } }
      elseif ($Lead) { if (Test-LeadName $name $n) { $hit = $true } }
      elseif ($name -eq $n) { $hit = $true }
    }
    if (-not $hit) { continue }
    $y = $c.BoundingRectangle.Y
    if (-not $best -or $y -lt $bestY) { $best = $e; $bestY = $y }
  }
  return $best
}

# 找到元素并对它做一件事，直到成功或超时。Claude 的界面边加载边重画，刚找到的元素可能马上失效，所以找和做一起重试。
# 记下这一步试了几轮（$script:rounds）、几轮是找到了元素却按不下去（$script:pressFails），失败时诊断里用
function Invoke-Step([string]$step, [scriptblock]$find, [scriptblock]$act, [int]$ms = $TimeoutMs) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($ms)
  $script:rounds = 0
  $script:pressFails = 0
  do {
    $script:rounds++
    $e = $null
    try {
      $e = & $find
      if ($e) {
        & $act $e | Out-Null
        return $e
      }
    } catch {
      $script:lastErr = [string]$_.Exception.Message
      if ($e) { $script:pressFails++ }
    }
    Start-Sleep -Milliseconds 150
  } while ([DateTime]::UtcNow -lt $deadline)
  $r = @{ ok = $false; code = 'ui-missing'; step = $step }
  if ($script:menuFlow) {
    # 在菜单里半路失败：把看到的菜单项带回去（被控端写进日志，Claude 再改菜单时好查），再把菜单收起来
    $r.seen = Encode (Get-MenuNames)
    if (-not (Close-Menus)) { $r.menuLeft = $true }
  }
  if ($script:onFail) { try { & $script:onFail $r } catch {} }
  Out-Result $r
}

# popout、newwin 把这个设成真：Invoke-Step 失败时带回菜单项名字、收起菜单
$script:menuFlow = $false
# 流程里展开过的按钮（"更多选项"这种网页里的下拉，收起它就能关上菜单）
$script:opener = $null
# pickenv 设的脚本块：Invoke-Step 失败、返回以前用它往结果里补诊断、收起下拉
$script:onFail = $null
# Invoke-Step 里最近一次出错的说明（找元素、按元素时抛的异常），pickenv、popout 失败时带回去
$script:lastErr = ''
# 当前这一步试了几轮、几轮找到了却按不下去（Invoke-Step 里记）
$script:rounds = 0
$script:pressFails = 0
# pickenv、newenv 记的：开始时入口按钮叫什么、第一次选完以后叫什么、选了几次（Add-EnvMenuInfo 带回去）
$script:chip0 = ''
$script:chip1 = ''
$script:picks = 0

# 屏幕上能看到的菜单项名字，" | "隔开，最长 300 字
function Get-MenuNames {
  $names = @()
  try { foreach ($e in (Find-All $CT::MenuItem)) { if (-not $e.Current.IsOffscreen) { $names += [string]$e.Current.Name } } } catch {}
  $s = $names -join ' | '
  if ($s.Length -gt 300) { $s = $s.Substring(0, 300) }
  return $s
}

# 把流程打开的菜单收起来，收干净了返回真。不发键盘（给主窗口发 Esc 可能打断正在跑的会话）、不动鼠标：
#   1. 展开着的子菜单（"文件"之类）用界面自动化收起（实测可以）；
#   2. 标题栏"菜单"按钮弹的是 Chromium 自己画的菜单（不是网页），在一个属于主窗口的弹出窗口里。
#      这个按钮只有展开、收起两种操作，菜单开着时读出来仍是收起，调收起、再调展开都关不掉（2026-12-10 实测）；
#      给那个弹出窗口发 WM_CANCELMODE 就关上了（同日实测，只发给菜单自己的弹出窗口，不发给主窗口）；
#   3. 网页里的下拉（popout 的"更多选项"）收起展开它的那个按钮。
function Close-Menus {
  $ecp = [System.Windows.Automation.ExpandCollapsePattern]::Pattern
  try {
    $items = @(Find-All $CT::MenuItem)
    [array]::Reverse($items)
    foreach ($e in $items) {
      $p = $null
      try { if ($e.TryGetCurrentPattern($ecp, [ref]$p) -and $p.Current.ExpandCollapseState -eq 'Expanded') { $p.Collapse() } } catch {}
    }
  } catch {}
  if ($script:opener) {
    $p = $null
    try { if ($script:opener.TryGetCurrentPattern($ecp, [ref]$p) -and $p.Current.ExpandCollapseState -eq 'Expanded') { $p.Collapse() } } catch {}
  }
  if (Wait-True { -not (Get-MenuNames) } 500) { return $true }
  try {
    Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class RcMenuHost {
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr r);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  // 只对属于 main 的（被它拥有、或是它的子窗口）、看得见的弹出窗口发 WM_CANCELMODE
  public static bool Cancel(long host, long main) {
    IntPtr h = new IntPtr(host), m = new IntPtr(main);
    if (host == 0 || host == main || !IsWindowVisible(h)) return false;
    if (GetWindow(h, 4) != m && GetAncestor(h, 1) != m) return false; // GW_OWNER、GA_PARENT
    IntPtr r; SendMessageTimeout(h, 0x001F, IntPtr.Zero, IntPtr.Zero, 0x0002, 1000, out r); // WM_CANCELMODE，SMTO_ABORTIFHUNG
    return true;
  }
}
'@
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $hosts = @()
    foreach ($m in (Find-All $CT::Menu)) {
      $p = $m
      for ($i = 0; $i -lt 12 -and $p; $i++) {
        $h = [long]$p.Current.NativeWindowHandle
        if ($h -eq $Hwnd) { break }
        if ($h -ne 0) { $hosts += $h; break }
        $p = $walker.GetParent($p)
      }
    }
    foreach ($h in ($hosts | Select-Object -Unique)) { [RcMenuHost]::Cancel($h, $Hwnd) | Out-Null }
  } catch {}
  return (Wait-True { -not (Get-MenuNames) } 1000)
}

# 等到 $test 返回真，超时返回假
function Wait-True([scriptblock]$test, [int]$ms) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($ms)
  do {
    try { if (& $test) { return $true } } catch {}
    Start-Sleep -Milliseconds 150
  } while ([DateTime]::UtcNow -lt $deadline)
  return $false
}

# 按一个按钮或菜单项。界面自动化里"按"有两种：展开（ExpandCollapse，带下拉的按钮和子菜单）和调用（Invoke，普通按钮）。
# 同一个按钮在不同版本的 Claude 里可能换一种：标题栏的"菜单"按钮在 6.6395 只认调用，6.28899 起只认展开，
# 按老办法调用就一直失败，手机上报"没找到要点的菜单"（2026-11-21）。所以优先用原来那种，不支持就换另一种
function Press($e, [string]$prefer) {
  $ecp = [System.Windows.Automation.ExpandCollapsePattern]::Pattern
  $ivp = [System.Windows.Automation.InvokePattern]::Pattern
  $p = $null
  if ($prefer -eq 'expand') {
    if ($e.TryGetCurrentPattern($ecp, [ref]$p)) { $p.Expand() } else { $e.GetCurrentPattern($ivp).Invoke() }
  } else {
    if ($e.TryGetCurrentPattern($ivp, [ref]$p)) { $p.Invoke() } else { $e.GetCurrentPattern($ecp).Expand() }
  }
}

$expand = { param($e) Press $e 'expand' }
$invoke = { param($e) Press $e 'invoke' }

# ---------------------------------------------------------------- pickenv 用的

function Limit-Text([string]$s, [int]$max = 300) {
  if ($s.Length -gt $max) { return $s.Substring(0, $max) }
  return $s
}

# 屏幕坐标写成"x,y,宽,高"（只含数字，结果 JSON 里直接放）；空的写 empty
function Format-Rect($rect) {
  if ($rect.IsEmpty) { return 'empty' }
  return '{0},{1},{2},{3}' -f [int]$rect.X, [int]$rect.Y, [int]$rect.Width, [int]$rect.Height
}

# 名字是不是环境按钮那样（"环境：<环境名>"）
function Test-EnvName([string]$n) {
  foreach ($p in $L.envPrefix) { if ($n.StartsWith($p)) { return $true } }
  return $false
}

# 名字像不像输入框下面的入口按钮，像哪一种：env（"环境：<环境名>"）、folder（"文件夹：…"，几个文件夹的"<名字> +N，文件夹：…"）、
# repo（"仓库：…"）；都不像返回空串（"运行位置：本地"之类）。见 $L 的 folderPrefix 那几行
function Get-ChipKind([string]$n) {
  if (Test-EnvName $n) { return 'env' }
  foreach ($p in $L.folderPrefix) { if ($n.StartsWith($p, [StringComparison]::Ordinal)) { return 'folder' } }
  foreach ($p in $L.folderMore) { if ($n -cmatch $p) { return 'folder' } }
  foreach ($p in $L.repoPrefix) { if ($n.StartsWith($p, [StringComparison]::Ordinal)) { return 'repo' } }
  return ''
}

# 下拉里的环境选项是不是环境 $target。选项的名字是"<环境名> ，编辑环境，右方向键 ，加星标，Shift 加向右箭头"这样的
# （19.9903 实测；"本电脑"没有"编辑环境"那段），按开头认：环境名后面要么什么都没有，要么是逗号（前面可以有空格），
# 所以"Golf"认不成"GolfDuel ，…"。不区分大小写（和以前一样）
function Test-EnvOption([string]$optName, [string]$target) {
  return $optName -match ('^' + [regex]::Escape($target) + '(\s*[，,]|$)')
}

# 名字像入口按钮（Get-ChipKind）、有位置、但不在屏幕上的按钮
function Get-OffscreenEnvButtons {
  $list = @()
  foreach ($b in (Find-All $CT::Button)) {
    try {
      $c = $b.Current
      if ($c.IsOffscreen -and -not $c.BoundingRectangle.IsEmpty -and (Get-ChipKind ([string]$c.Name))) { $list += $b }
    } catch {}
  }
  return $list
}

# 从候选（带 X、Y、H 的对象）里挑环境按钮：最靠上的那一行（上沿和最靠上的差不到半个按钮高）里最左边的那个。
# Claude 19.39161 起已有会话的输入框下面并排两个名字以"环境："开头的按钮："环境：<环境名>"在左，
# "环境：本地"在右（它是运行位置，新会话窗口里叫"运行位置：本地"，展开是本地 / 云端 / SSH / 分支 / 工作树）。
# 按位置挑，用户有个环境就叫"本地"时左边那个是"环境：本地"，也认得对。单独拿出来是为了能在测试里用假的候选跑。
# 入口叫"文件夹：…"的已有会话里是"文件夹：<文件夹名>"在左、"环境：本地"在右，同样取左边的
function Select-EnvChip($list) {
  $list = @($list | Where-Object { $_ })
  if (-not $list.Count) { return $null }
  $top = ($list | Measure-Object -Property Y -Minimum).Minimum
  $row = @($list | Where-Object { ($_.Y - $top) -lt [Math]::Max(10, $_.H / 2) })
  return ($row | Sort-Object -Property X | Select-Object -First 1)
}

# 从窗口里的按钮（@{ e; name; y; on }）里挑"建议的任务"卡片上要按的那个：@{ hit } 或 @{ step = 没挑到的原因 }。
# 卡片从上到下：标题（右边是名字带标题的"忽略建议 <标题>"）、说明、一行按钮（"选项""在此处操作""开始会话"），一条回复里几张卡片往下排。
# 用"忽略建议 <标题>"认是哪一张；同名的有两张就不按（card-twins），分不清哪张是用户同意的。
# 它下面、下一张卡片上面，"在此处操作"和"开始会话"在同一行的那一行才是它的按钮；要按的那个灰着（正在启动）就算没有，
# 不能接着往下找：短文案"开始""Start"很常见，会按到别的东西上。单独拿出来是为了能在测试里用假的按钮跑
function Select-CardButton($rows, [string]$want, [string]$choice) {
  $mine = @($L.dismissCard | ForEach-Object { $_ -f $want })
  $leads = @($L.dismissCard | ForEach-Object { $_ -f '' })
  $cards = @($rows | Where-Object { $mine -ccontains $_.name })
  if (-not $cards.Count) { return @{ step = 'card' } }
  if ($cards.Count -gt 1) { return @{ step = 'card-twins' } }
  $card = $cards[0]
  $pick = $card
  if ($choice -ne 'dismiss') {
    $below = @($rows | Where-Object { $_.y -gt $card.y } | Sort-Object { $_.y })
    $next = $below | Where-Object { $n = $_.name; $leads | Where-Object { $n.StartsWith($_, [StringComparison]::Ordinal) } } | Select-Object -First 1
    if ($next) { $below = @($below | Where-Object { $_.y -lt $next.y }) }
    $start = $below | Where-Object { $L.startCard -ccontains $_.name } | Select-Object -First 1
    $here = $below | Where-Object { $L.hereCard -ccontains $_.name } | Select-Object -First 1
    if (-not $start -or -not $here -or [Math]::Abs($start.y - $here.y) -ge 10) { return @{ step = 'card-button' } }
    $pick = if ($choice -eq 'start') { $start } else { $here }
  }
  if (-not $pick.on) { return @{ step = 'card-button' } }
  return @{ hit = $pick }
}

# 输入框下面的环境按钮，也就是入口（名字像 Get-ChipKind 认的那几种、在屏幕上，按 Select-EnvChip 挑）。没有返回空
function Get-EnvButton {
  $list = @()
  foreach ($b in (Find-All $CT::Button)) {
    $c = $b.Current
    if ($c.IsOffscreen -or -not (Get-ChipKind ([string]$c.Name))) { continue }
    $r = $c.BoundingRectangle
    $list += [pscustomobject]@{ El = $b; X = $r.X; Y = $r.Y; H = $r.Height }
  }
  $pick = Select-EnvChip $list
  if ($pick) { return $pick.El }
  return $null
}

# 入口按钮这会儿叫什么，没找到是空串
function Get-ChipName {
  $b = Get-EnvButton
  if ($b) { return [string]$b.Current.Name }
  return ''
}

# $root 下面的搜索框：按名字（$L.envSearch）找；-Single 时名字都对不上、但 $root 里在屏幕上的输入框只有一个，就用它
# （只在环境下拉里这样做：Claude 改了搜索框的名字也认得出，19.39161 就改过一次，新名字的英文没查到）
function Find-EnvSearch($root, [switch]$Single) {
  $e = Find-Named $CT::Edit $L.envSearch -Root $root
  if ($e -or -not $Single) { return $e }
  $edits = @()
  foreach ($x in $root.FindAll($Scope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Edit)))) {
    # 已经不在了的元素也报"在屏幕上"，但位置是空的（Find-Named 的说明）
    $c = $x.Current
    $r = $c.BoundingRectangle
    if (-not $c.IsOffscreen -and $r -and -not $r.IsEmpty) { $edits += $x }
  }
  if ($edits.Count -eq 1) { $script:searchBy = 'only-edit'; return $edits[0] }
  return $null
}

# 展开环境按钮后弹出的下拉。Claude 19.9903.1.0 实测（2026-12-13）是一个 Menu，名字和按钮一样（"环境：<当前环境名>"），
# 里面有"搜索环境"框、各个环境（RadioButton）、"新建环境"等菜单项；19.39161 起还是这个 Menu，搜索框改名"搜索文件夹和环境"，
# 下面是"最近使用"（CheckBox）和"文件夹""连接 GitHub""环境""打开文件夹"几个菜单项。
# 下拉的名字和入口按钮一样，所以入口叫"文件夹：…""仓库：…"时下拉也叫这个（2026-12-20 实测）。
# 名字像入口（Get-ChipKind）的 Menu 有几个时，认里面有搜索框的那个；都没有搜索框就取第一个；名字都对不上时认里面有搜索框（按名字）的 Menu。
# 没有返回空
function Get-EnvMenu {
  $named = @()
  $others = @()
  foreach ($x in (Find-All $CT::Menu)) {
    $c = $x.Current
    if ($c.IsOffscreen) { continue }
    if (Get-ChipKind ([string]$c.Name)) { $named += $x } else { $others += $x }
  }
  foreach ($x in $named) { if (Find-EnvSearch $x -Single) { return $x } }
  if ($named.Count) { return $named[0] }
  foreach ($x in $others) { if (Find-Named $CT::Edit $L.envSearch -Root $x) { return $x } }
  return $null
}

# 环境下拉里展开的"环境"子菜单（Claude 19.39161 起，名字就是"环境"的 Menu）。没有返回空
function Get-EnvSubmenu {
  return (Find-Named $CT::Menu $L.envSubmenu)
}

# $root 下面名字对得上环境 $target 的选项（RadioButton，按 Test-EnvOption 认）。
# 19.39161 的下拉里"最近使用"的环境和搜出来的文件夹是 CheckBox（勾上是把文件夹加进这个会话，不是换环境），不认
function Find-EnvOption($root, [string]$target) {
  $cond = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::RadioButton)
  foreach ($o in $root.FindAll($Scope::Descendants, $cond)) {
    $c = $o.Current
    if (-not $c.IsOffscreen -and (Test-EnvOption ([string]$c.Name) $target)) { return $o }
  }
  return $null
}

# 名字像"再显示 N 项"
function Test-ShowMore([string]$name) {
  foreach ($p in $L.envShowMore) { if ($name -cmatch $p) { return $true } }
  return $false
}

# $root 下面的"再显示 N 项"菜单项，没有返回空
function Find-ShowMore($root) {
  foreach ($e in $root.FindAll($Scope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::MenuItem)))) {
    $c = $e.Current
    if (-not $c.IsOffscreen -and (Test-ShowMore ([string]$c.Name))) { return $e }
  }
  return $null
}

# 环境下拉里"环境"那一项（子菜单），展开着的就不再展开；返回它，没有返回空
function Open-EnvSubmenu {
  $m = Get-EnvMenu
  if (-not $m) { return $null }
  $item = Find-Named $CT::MenuItem $L.envSubmenu -Root $m
  if (-not $item) { return $null }
  $p = $null
  if ($item.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) {
    if ($p.Current.ExpandCollapseState -ne 'Expanded') { $p.Expand() }
  } else { Press $item 'invoke' }
  return $item
}

# 展开下拉以后在哪里找搜索框和选项：找到过下拉（scope 是 menu）就只在下拉里找，下拉一时找不到返回空（调用方当没找到、重试），
# 不退回整个窗口（那样又会找到页面卡片里的搜索框）；没找到过下拉（旧版）在整个窗口里找
function Get-EnvScope {
  if ($script:envIn -ne 'menu') { return $win }
  return (Get-EnvMenu)
}

# 环境下拉开着没有：找得到下拉，或者环境按钮读出来是展开的
function Test-EnvMenuOpen {
  if (Get-EnvMenu) { return $true }
  $b = Get-EnvButton
  $p = $null
  return [bool]($b -and $b.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p) -and $p.Current.ExpandCollapseState -eq 'Expanded')
}

# 把环境下拉收起来，收干净了返回真。对环境按钮调收起（Claude 19.9903 实测下拉就关了；19.39161 实测"环境"子菜单开着时
# 也是一起关上），不发键盘、不动鼠标。
# 先等 $settleMs 看它自己关不关，免得和它自己关撞上（读到展开、调收起时它已经关了，说不准这一下会不会又把它打开）
function Close-EnvMenu([int]$settleMs = 300) {
  if (Wait-True { -not (Test-EnvMenuOpen) } $settleMs) { return $true }
  try {
    $b = Get-EnvButton
    $p = $null
    if ($b -and $b.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p) -and $p.Current.ExpandCollapseState -ne 'Collapsed') { $p.Collapse() }
  } catch {}
  return (Wait-True { -not (Test-EnvMenuOpen) } 1000)
}

# 没等到环境按钮时往结果里补的诊断（被控端写进日志，下次好查）：
#   onscreen / offscreen：名字像入口（Get-ChipKind："环境：""文件夹：""仓库："开头的）、在屏幕上 / 不在屏幕上的按钮各几个；
#   offRects：不在屏幕上的那几个的位置（最多 5 个，分号隔开）；
#   winRect：窗口的位置；winState：窗口是 Normal、Maximized 还是 Minimized；scrolled：试着把不在屏幕上的环境按钮滚进来几次；
#   buttons：当时在屏幕上的按钮名字（" | "隔开，最长 300 字）；docs：页面标题；err：最后一次出错的说明。后三个是 UTF-8 的 base64
function Add-EnvButtonInfo($r) {
  $vis = @()
  $off = @()
  $on = 0
  try {
    foreach ($b in (Find-All $CT::Button)) {
      try {
        $c = $b.Current
        $n = [string]$c.Name
        if (Get-ChipKind $n) {
          if ($c.IsOffscreen) { $off += (Format-Rect $c.BoundingRectangle) } else { $on++; $vis += $n }
        } elseif (-not $c.IsOffscreen) { $vis += $n }
      } catch {}
    }
  } catch {}
  $r.onscreen = $on
  $r.offscreen = $off.Count
  if ($off.Count) { $r.offRects = (@($off | Select-Object -First 5) -join ';') }
  try { $r.winRect = Format-Rect $win.Current.BoundingRectangle } catch {}
  try {
    $wp = $null
    if ($win.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$wp)) { $r.winState = [string]$wp.Current.WindowVisualState }
  } catch {}
  $r.scrolled = [int]$script:scrolls
  $r.buttons = Encode (Limit-Text ($vis -join ' | '))
  try { $r.docs = Encode (Limit-Text ((@(foreach ($d in (Find-All $CT::Document)) { [string]$d.Current.Name })) -join ' | ')) } catch {}
  if ($script:lastErr) { $r.err = Encode (Limit-Text $script:lastErr 200) }
}

# $root 下面在屏幕上的环境选项、勾选项、菜单项、输入框的名字（" | "隔开，最长 300 字）；输入框写成"[输入框] 名字"
function Get-EnvMenuNames($root) {
  $names = @()
  $types = @($CT::RadioButton, $CT::CheckBox, $CT::MenuItem, $CT::Edit)
  $cond = New-Object System.Windows.Automation.OrCondition(
    [System.Windows.Automation.Condition[]]@($types | ForEach-Object { New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $_) }))
  foreach ($e in $root.FindAll($Scope::Descendants, $cond)) {
    try {
      $c = $e.Current
      if ($c.IsOffscreen) { continue }
      $names += $(if ($c.ControlType -eq $CT::Edit) { '[输入框] ' + [string]$c.Name } else { [string]$c.Name })
    } catch {}
  }
  return (Limit-Text ($names -join ' | '))
}

# 展开下拉以后失败时往结果里补的：scope；level（menu / submenu：卡在下拉第一层，还是走到了"环境"子菜单）；
# seen 是下拉第一层里（旧版是整个窗口里）在屏幕上的环境选项、勾选项、菜单项、输入框（" | "隔开，最长 300 字）；
# subSeen 是"环境"子菜单开着时里面的；typed 是搜索框里当时的字；searchBy 是 only-edit 时搜索框是按"下拉里唯一的输入框"认的；
# chip 是开始时入口按钮叫什么，chip1 是第一次选完以后叫什么（选了两次时），chipNow 是这会儿叫什么（没找到入口是空的），picks 是选了几次；
# err 同上（seen、subSeen、typed、chip、chip1、chipNow、err 是 UTF-8 的 base64）。然后把下拉收起来，收不掉带 menuLeft
function Add-EnvMenuInfo($r) {
  if ($script:envIn) { $r.scope = $script:envIn }
  if ($script:envLevel) { $r.level = $script:envLevel }
  if ($script:how) { $r.how = $script:how }
  if ($script:searchBy) { $r.searchBy = $script:searchBy }
  if ($script:chip0) { $r.chip = Encode $script:chip0 }
  if ($script:chip1) { $r.chip1 = Encode $script:chip1 }
  if ($script:picks) { $r.picks = [int]$script:picks }
  try { $r.chipNow = Encode (Get-ChipName) } catch {}
  try {
    $root = Get-EnvScope
    if ($root) {
      $r.seen = Encode (Get-EnvMenuNames $root)
      $box = Find-EnvSearch $root -Single:($script:envIn -eq 'menu')
      if ($box) { $r.typed = Encode (Limit-Text ([string]$box.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value) 100) }
    } else { $r.seen = '' }
    $sub = Get-EnvSubmenu
    if ($sub) { $r.subSeen = Encode (Get-EnvMenuNames $sub) }
  } catch { if (-not $r.ContainsKey('seen')) { $r.seen = '' } }
  if ($script:lastErr) { $r.err = Encode (Limit-Text $script:lastErr 200) }
  if (-not (Close-EnvMenu)) { $r.menuLeft = $true }
}

# popout 卡在"更多选项"时往结果里补的主窗口的情况（被控端写进日志）。2026-12-19 Claude 19.39161 上打开会话连着两次
# 卡在这一步，日志里只有"ui-missing: more-options"，事后在电脑上没能复现，所以把当时的情况带回来：
#   rounds：找了几轮；pressFails：几轮找到了按钮、按的时候出错；
#   onscreen / offscreen：名字对得上（"<标题> 的更多选项"）的按钮在屏幕上 / 不在屏幕上各几个；rects：它们的位置（最多 5 个，
#   不在屏幕上的带 off）；winRect、winState：窗口位置和状态；fg：窗口在不在最前面；
#   winTitle：窗口标题；top：标题栏一带（窗口上沿往下 120 像素以内）在屏幕上的按钮名字；docs：页面标题；docCount：页面（Document）几个；
#   err：最后一次出错的说明。winTitle、top、docs、err 是 UTF-8 的 base64。
#   主窗口自己的页面（Claude 日志里的 shell page，启动约 1 分钟后被结束进程）在界面自动化里看不到（页面活着时也只有 claude.ai 那一个 Document），
#   它的状态由被控端从 Claude 的日志里读（index.js 的 describeShellPage）
function Add-PopoutInfo($r, [string[]]$names) {
  $r.rounds = [int]$script:rounds
  if ($script:pressFails) { $r.pressFails = [int]$script:pressFails }
  $on = 0
  $off = 0
  $rects = @()
  $top = @()
  $winY = $null
  try { $wr = $win.Current.BoundingRectangle; $r.winRect = Format-Rect $wr; if (-not $wr.IsEmpty) { $winY = $wr.Y } } catch {}
  try {
    foreach ($b in (Find-All $CT::Button)) {
      try {
        $c = $b.Current
        $n = [string]$c.Name
        $br = $c.BoundingRectangle
        if ($names -contains $n) {
          if ($c.IsOffscreen) { $off++ } else { $on++ }
          if ($rects.Count -lt 5) { $rects += ((Format-Rect $br) + $(if ($c.IsOffscreen) { ' off' } else { '' })) }
        }
        if (-not $c.IsOffscreen -and $null -ne $winY -and -not $br.IsEmpty -and ($br.Y - $winY) -lt 120) { $top += $n }
      } catch {}
    }
  } catch {}
  $r.onscreen = $on
  $r.offscreen = $off
  if ($rects.Count) { $r.rects = ($rects -join ';') }
  $r.top = Encode (Limit-Text ($top -join ' | '))
  try {
    $wp = $null
    if ($win.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$wp)) { $r.winState = [string]$wp.Current.WindowVisualState }
  } catch {}
  try { $r.winTitle = Encode (Limit-Text ([string]$win.Current.Name) 200) } catch {}
  try {
    Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class RcFg { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); }
'@
    $r.fg = ([RcFg]::GetForegroundWindow().ToInt64() -eq $Hwnd)
  } catch {}
  try {
    $docList = @(Find-All $CT::Document)
    $r.docCount = $docList.Count
    $r.docs = Encode (Limit-Text ((@(foreach ($d in $docList) { [string]$d.Current.Name })) -join ' | '))
  } catch {}
  if ($script:lastErr) { $r.err = Encode (Limit-Text $script:lastErr 200) }
}

switch ($Action) {
  'popout' {
    $t = Decode $Title
    if (-not $t) { Out-Result @{ ok = $false; code = 'bad-args' } }
    $names = @($L.moreOptions | ForEach-Object { $_ -f $t })
    # 主窗口刚收到打开会话的链接，等它切到这个会话；标题栏上的"更多选项"比侧栏里的靠上。
    # 2026-12-19（Claude 19.39161）手机上连着两次卡在这一步（ui-missing: more-options），日志里没有别的线索。
    # 事后在电脑上试了空闲的、正在跑的、同名的会话，刚关掉窗口又开的，主窗口被别的窗口盖着的，会话一直在输出时反复找按钮，
    # 都没复现：按钮名字没变、在屏幕上、认展开，找一轮 0.1 秒。界面重画时元素失效也不会让这一步整轮作废（按名字找，
    # 失效的元素名字读出来是空，见 Find-Named 的说明）。所以只是失败时带回主窗口当时的情况（Add-PopoutInfo），下次出现时看日志
    $script:menuFlow = $true
    $script:onFail = { param($r) Add-PopoutInfo $r $names }
    $script:opener = Invoke-Step 'more-options' { Find-Named $CT::Button $names } $expand
    $script:onFail = $null
    Invoke-Step 'open-in' { Find-Named $CT::MenuItem $L.openIn } $expand 3000 | Out-Null
    Invoke-Step 'new-window' { Find-Named $CT::MenuItem $L.newWindow } $invoke 3000 | Out-Null
    Out-Result @{ ok = $true }
  }
  'newwin' {
    $script:menuFlow = $true
    $script:opener = Invoke-Step 'menu' { Find-Named $CT::Button $L.menu } $invoke
    Invoke-Step 'file' { Find-Named $CT::MenuItem $L.file } $expand 3000 | Out-Null
    # 旧版的"在新窗口中新建会话"名字独一无二，在整个窗口里找；
    # 新版的"新建窗口"只在"文件"展开的那个子菜单（名字是"文件"的菜单）里找，免得认成别处同名的项。
    # 旧版里如果两项都有，按旧的那项（它明确是开新会话）。step 名沿用 new-in-window（被控端按它重试、自检里显示）
    $script:via = ''
    Invoke-Step 'new-in-window' {
      $e = Find-Named $CT::MenuItem $L.newInWindow -Accel
      if ($e) { $script:via = 'new-in-window'; return $e }
      foreach ($m in (Find-All $CT::Menu)) {
        if ($m.Current.IsOffscreen -or ($L.file -notcontains $m.Current.Name)) { continue }
        $e = Find-Named $CT::MenuItem $L.fileNewWindow -Accel -Root $m
        if ($e) { $script:via = 'new-window'; return $e }
      }
      return $null
    } $invoke 3000 | Out-Null
    Out-Result @{ ok = $true; via = $script:via }
  }
  'pickenv' {
    # Claude 19.9903.1.0（2026-12-11 自动升级）以后这一步老失败（日志里 env-confirm、env-option），2026-12-13 实测查清两个原因：
    #   1. 新会话页面上多了一块"最近使用的环境"卡片，里面有自己的"搜索环境"框，比下拉里的那个靠上；在整个窗口里找搜索框，
    #      环境名就填进了卡片里，下拉没被筛选，不在"最近"里的环境（被"更多"收起来了）找不到（env-option）。
    #      所以展开环境按钮后先找下拉（Get-EnvMenu），搜索框和选项都只在下拉里找；等 3 秒还没有下拉（旧版）才在整个窗口里找。
    #   2. 下拉里的环境是 RadioButton，对它"调用"（Invoke），下拉关上了，环境却没变，或者换成了下拉里当时高亮的那一项
    #      （实测一次变成了"本电脑"，env-confirm）；用 SelectionItem 的 Select()，0.3 秒内按钮就变成"环境：<环境名>"，下拉自己关上。
    #      所以选项支持 SelectionItem 就用 Select()，不支持（旧版）才调用。
    # 还有一次（2026-12-13 22:14，电脑刚开机、Claude 刚自启动完）新窗口出来后 10 秒没找到环境按钮（env-button），没能复现。
    # 所以等按钮的时间放宽（被控端给 20 秒）；名字对、但不在屏幕上的环境按钮，隔 2 秒试着滚进屏幕一次（只滚动，不按）；
    # 还是没等到就把当时窗口里的情况带回去（Add-EnvButtonInfo），被控端写进日志。
    # Claude 19.39161.4.0（2026-12-19 自动升级）又改了下拉，新建会话报 env-search（2026-12-19 实测）：
    #   3. 下拉里的搜索框改名"搜索文件夹和环境"。在它里面填环境名，下拉第一层按"文件夹""环境"两组列出搜到的，"环境"组里还是
    #      RadioButton，Select() 照样选得上（不在"最近使用"里的也行）。不填时第一层只有"最近使用"（里面的环境是 CheckBox，
    #      勾选的意思，不用它）和"文件夹""连接 GitHub""环境""打开文件夹"几项；全部环境收在"环境"子菜单里，只列前 3 个，
    #      后面是"再显示 N 项"。所以搜索框认新旧两个名字，名字都对不上时用下拉里唯一的输入框；下拉里连输入框都没有时，
    #      展开"环境"子菜单找，不在前几个里就按一次"再显示 N 项"（level 是 submenu）。
    #   4. 已有会话的输入框下面并排两个"环境："开头的按钮（右边的"环境：本地"是运行位置），所以找环境按钮、判断选没选上、
    #      收下拉都用 Get-EnvButton（最靠上那一行里最左边的），不取"名字以'环境：'开头的随便哪个"
    # 2026-12-20 手机新建会话又两次没选上（Claude 还是 19.39161；env-button、env-confirm 各一次），在电脑上实测查清：
    #   5. 入口按钮不一定叫"环境：…"：上一个会话用的是文件夹时，新会话沿用它，入口叫"文件夹：<文件夹名>"，右边多一个"运行位置：本地"；
    #      只认"环境："就找不到入口（env-button）。所以入口也认"文件夹：""仓库："开头的（Get-ChipKind），展开是同一个下拉。
    #   6. 从"文件夹：…""仓库：…"，或者从带着"运行位置"的"环境：<别的环境>"去选一个环境，第一下常常只是把那个环境的文件夹
    #      带了进来：下拉关上，入口变成"文件夹：<它的文件夹名>"或"仓库：N 个仓库"，不是"环境：<环境名>"（env-confirm，日志里
    #      下拉里的选项是"没有"，因为下拉已经关了）。对同一个环境再选一次，入口才变成"环境：<环境名>"，"运行位置"按钮也没了。
    #      用 Select() 还是调用都一样（两种都试过）。所以第一下没选上就再选一次（picks 是 2），还不行才算失败；
    #      入口每次叫什么都带回去（chip、chip1、chipNow），被控端写进日志
    $name = Decode $EnvName
    if (-not $name) { Out-Result @{ ok = $false; code = 'bad-args' } }
    $want = $L.envPrefix | ForEach-Object { $_ + $name }
    $isWanted = { $b = Get-EnvButton; $b -and ($want -contains $b.Current.Name) }
    $script:envIn = $null
    $script:envLevel = ''
    $script:how = ''
    $script:searchBy = ''
    $script:more = $false
    $script:scrolls = 0
    $script:scrollAt = [DateTime]::UtcNow.AddMilliseconds(2000)
    # 新窗口刚出来，输入框要等一会儿才有，界面还会边加载边重画
    $findChip = {
      $b = Get-EnvButton
      if ($b) { return $b }
      if ([DateTime]::UtcNow -ge $script:scrollAt) {
        $script:scrollAt = [DateTime]::UtcNow.AddMilliseconds(2000)
        foreach ($o in @(Get-OffscreenEnvButtons)) {
          $sp = $null
          try { if ($o.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$sp)) { $sp.ScrollIntoView(); $script:scrolls++ } } catch {}
        }
      }
      return $null
    }
    $script:onFail = { param($r) Add-EnvButtonInfo $r }
    $chip = Invoke-Step 'env-button' $findChip { param($e) }
    $script:chip0 = [string]$chip.Current.Name
    $done = @{ ok = $true; chip = (Encode $script:chip0); chipKind = (Get-ChipKind $script:chip0) }
    if ($script:scrolls) { $done.scrolled = $script:scrolls }
    # 已经是这个环境就不用选
    if (Wait-True $isWanted 300) { $done.already = $true; Out-Result $done }
    # 从这里起下拉可能开着：失败时带回下拉里的选项，并把下拉收起来，不留在屏幕上
    $script:onFail = { param($r) Add-EnvMenuInfo $r }
    $findBox = {
      $root = Get-EnvScope
      if ($root) { Find-EnvSearch $root -Single:($script:envIn -eq 'menu') }
    }
    $pickOption = {
      param($e)
      $sp = $null
      try {
        if ($e.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sp)) { $script:how = 'select'; $sp.Select() }
        else { $script:how = 'invoke'; Press $e 'invoke' }
      } catch { if (-not (Wait-True $isWanted 500)) { throw } }
    }
    # 选一次：展开入口，在下拉里找到这个环境按下去
    $pickOnce = {
      $script:picks++
      # 展开、选中报了错但其实做成了（显示器关着时实测展开报"状态不对"，下拉却开了）：Invoke-Step 会再做一次，
      # 对开着的下拉再展开一次反而把它关上，所以报错时先看是不是已经做成了，做成了就不当失败
      Invoke-Step 'env-button' { Get-EnvButton } {
        param($e)
        try { Press $e 'expand' } catch { if (-not (Wait-True { Test-EnvMenuOpen } 500)) { throw } }
      } 5000 | Out-Null
      # 下拉实测展开后 0.4 秒内就有；多等一会儿是怕显示器刚叫醒、界面自动化读到的还没跟上（docs/07 第 6 节）。
      # 等不到才当是旧版，在整个窗口里找（旧版多等这 3 秒）
      $script:envIn = if (Wait-True { [bool](Get-EnvMenu) } 3000) { 'menu' } else { 'window' }
      $script:envLevel = if ($script:envIn -eq 'menu') { 'menu' } else { '' }
      $script:searchBy = ''
      # 下拉里有搜索框（19.9903、19.39161 都有）：填环境名，在下拉第一层里选；旧版在整个窗口里找，和以前一样
      if ($script:envIn -ne 'menu' -or (Wait-True { [bool](& $findBox) } 1500)) {
        Invoke-Step 'env-search' $findBox {
          param($e) $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($name)
        } 3000 | Out-Null
        Invoke-Step 'env-option' {
          $root = Get-EnvScope
          if ($root) { Find-EnvOption $root $name }
        } $pickOption 3000 | Out-Null
      } else {
        # 下拉里没有搜索框：展开"环境"子菜单，在里面找；不在前几个里就按一次"再显示 N 项"
        $script:envLevel = 'submenu'
        Invoke-Step 'env-submenu' { Open-EnvSubmenu } { param($e) } 3000 | Out-Null
        $script:moreShown = $false
        Invoke-Step 'env-option' {
          $sub = Get-EnvSubmenu
          if (-not $sub) { return $null }
          $o = Find-EnvOption $sub $name
          if ($o) { return $o }
          if (-not $script:moreShown) {
            $m = Find-ShowMore $sub
            if ($m) { $script:moreShown = $true; Press $m 'invoke' }
          }
          return $null
        } $pickOption 4000 | Out-Null
        if ($script:moreShown) { $script:more = $true }
      }
    }
    & $pickOnce
    # 选完以后入口变成"环境：<环境名>"就是选上了。第一下只把文件夹带进来时（上面第 6 条），入口 0.3 秒内就换成别的名字、下拉关上，
    # 这时不用干等满 3 秒：入口名字变了、下拉关了，再看 0.6 秒还不是"环境：<环境名>"，就当这一下没选上
    Wait-True { $n = Get-ChipName; ($want -contains $n) -or ($n -and $n -ne $script:chip0 -and -not (Get-EnvMenu)) } 3000 | Out-Null
    if (-not (Wait-True $isWanted 600)) {
      # 再选一次：下拉还开着就先收起来，记下入口这会儿叫什么
      Close-EnvMenu 300 | Out-Null
      $script:chip1 = Get-ChipName
      & $pickOnce
      if (-not (Wait-True $isWanted 3000)) {
        $r = @{ ok = $false; code = 'ui-missing'; step = 'env-confirm' }
        Add-EnvMenuInfo $r
        Out-Result $r
      }
      $done.picks = [int]$script:picks
      $done.chip1 = Encode $script:chip1
    }
    # 选上以后下拉自己关上（19.9903、19.39161 实测）；1 秒还没关的话收起来
    if (-not (Close-EnvMenu 1000)) { $done.menuLeft = $true }
    $done.how = $script:how
    $done.scope = $script:envIn
    if ($script:envLevel) { $done.level = $script:envLevel }
    if ($script:searchBy) { $done.searchBy = $script:searchBy }
    if ($script:more) { $done.more = $true }
    Out-Result $done
  }
  'newenv' {
    # 和用户在 Claude 里手动新建环境一样（docs/07 第 9 节，Claude 6.28899 实测）：
    #   环境菜单 > 新建环境 > 弹出"新建环境"框（默认"本地"）> 文件夹下拉 > 选择一个文件夹 > Windows 的选择文件夹框 >
    #   名称 > 创建环境 > 没信任过的目录弹"信任此工作区？"> 信任工作区 > 框关掉，新会话的环境变成新建的这个。
    # Claude 自己把环境记进 ccd-session-presets.json、把信任记进 ~/.claude.json，被控端不碰这两个文件
    $dir = Decode $Folder
    $name = Decode $EnvName
    if (-not $dir -or -not $name) { Out-Result @{ ok = $false; code = 'bad-args' } }
    $leaf = Split-Path -Leaf $dir
    $want = $L.envPrefix | ForEach-Object { $_ + $name }
    $isWanted = { $b = Get-EnvButton; $b -and ($want -contains $b.Current.Name) }

    # 入口和 pickenv 一样认"环境：""文件夹：""仓库："（Get-EnvButton，2026-12-20）；没找到时带回窗口里的情况，找到了记下它叫什么
    $script:onFail = { param($r) Add-EnvButtonInfo $r }
    $chip = Invoke-Step 'env-button' { Get-EnvButton } $expand 8000
    try { $script:chip0 = [string]$chip.Current.Name } catch {}
    # Claude 19.39161 起"新建环境"收进了下拉里的"环境"子菜单，名字后面多了一句说明（"新建环境 保存文件夹和分支，方便重复使用"，
    # 2026-12-19 实测）。所以按 Test-LeadName 认；下拉第一层没有就把"环境"子菜单展开再找（19.9903 及以前在第一层）。
    # 没找到时带回下拉两层里的东西（Add-EnvMenuInfo，level 看卡在哪一层）、收起下拉
    $script:envIn = 'menu'
    $script:envLevel = 'menu'
    $script:onFail = { param($r) Add-EnvMenuInfo $r }
    Invoke-Step 'new-env' {
      $e = Find-Named $CT::MenuItem $L.newEnv -Lead
      if ($e) { return $e }
      if (Open-EnvSubmenu) { $script:envLevel = 'submenu' }
      return $null
    } $invoke 5000 | Out-Null
    $script:onFail = $null
    $dlg = Invoke-Step 'env-dialog' { Find-Named $CT::Window $L.newEnv } { param($e) } 5000
    # 文件夹那一栏是个下拉（名字是"添加"），展开后最下面是"选择一个文件夹"，按了弹出 Windows 的选择文件夹框
    Invoke-Step 'folder-box' { Find-Named $CT::ComboBox $L.folderBox } $expand 3000 | Out-Null

    # Windows 的选择文件夹框是 Claude 主进程开的普通对话框（类名 #32770），里面是老式的 Win32 控件：
    # 路径框编号 1152，"选择文件夹"按钮编号 1。直接发窗口消息填路径、按按钮，不动鼠标键盘
    Add-Type -TypeDefinition @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class RcFolderDlg {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, string l);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  static string Cls(IntPtr h) { var s = new StringBuilder(64); GetClassName(h, s, 64); return s.ToString(); }
  public static long[] Dialogs(uint pid) {
    var r = new List<long>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && IsWindowVisible(h) && Cls(h) == "#32770") r.Add(h.ToInt64()); return true; }, IntPtr.Zero);
    return r.ToArray();
  }
  static IntPtr Child(IntPtr dlg, string cls, int id) {
    IntPtr hit = IntPtr.Zero;
    EnumChildWindows(dlg, (h, l) => { if (GetDlgCtrlID(h) == id && Cls(h) == cls) { hit = h; return false; } return true; }, IntPtr.Zero);
    return hit;
  }
  public static bool SetPath(long dlg, string path) {
    IntPtr e = Child(new IntPtr(dlg), "Edit", 1152);
    if (e == IntPtr.Zero) return false;
    SendMessage(e, 0x000C, IntPtr.Zero, path); // WM_SETTEXT
    return true;
  }
  public static void Press(long dlg, int id) {
    IntPtr b = Child(new IntPtr(dlg), "Button", id);
    PostMessage(new IntPtr(dlg), 0x0111, new IntPtr(id), b); // WM_COMMAND
  }
  public static bool Open(long dlg) { return IsWindow(new IntPtr(dlg)) && IsWindowVisible(new IntPtr(dlg)); }
}
'@
    $claudePid = [uint32]$win.Current.ProcessId
    $before = @([RcFolderDlg]::Dialogs($claudePid))
    Invoke-Step 'choose-folder' { Find-Named $CT::Button $L.chooseDir } $invoke 3000 | Out-Null
    $script:picker = 0
    if (-not (Wait-True { $script:picker = @([RcFolderDlg]::Dialogs($claudePid) | Where-Object { $before -notcontains $_ })[0]; [bool]$script:picker } 5000)) {
      Out-Result @{ ok = $false; code = 'ui-missing'; step = 'folder-dialog' }
    }
    $picker = $script:picker
    if (-not [RcFolderDlg]::SetPath($picker, $dir)) {
      [RcFolderDlg]::Press($picker, 2)
      Out-Result @{ ok = $false; code = 'ui-missing'; step = 'folder-path' }
    }
    # 第一次按"选择文件夹"是进到这个目录里，再按一次才是选中当前目录（实测）；进去时就选上了的话框已经关了
    $closed = $false
    for ($i = 0; $i -lt 3 -and -not $closed; $i++) {
      [RcFolderDlg]::Press($picker, 1)
      $closed = Wait-True { -not [RcFolderDlg]::Open($picker) } 1500
    }
    if (-not $closed) {
      [RcFolderDlg]::Press($picker, 2)
      Out-Result @{ ok = $false; code = 'ui-missing'; step = 'folder-select' }
    }
    # 选上以后框里出现这个文件夹（名字是目录的最后一段，旁边有"移除 <名字>"）
    $removeNames = $L.removeDir | ForEach-Object { $_ -f $leaf }
    Invoke-Step 'folder-confirm' { Find-Named $CT::Button $removeNames } { param($e) } 3000 | Out-Null

    Invoke-Step 'env-name' { Find-Named $CT::Edit $L.envNameBox } {
      param($e) $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($name)
    } 3000 | Out-Null
    Invoke-Step 'env-create' { Find-Named $CT::Button $L.createEnv } { param($e) try { $e.SetFocus() } catch {}; Press $e 'invoke' } 3000 | Out-Null

    # 按了"创建环境"：没信任过的目录弹"信任此工作区？"，信任过的框直接关掉、环境换成新建的这个
    $script:trustWin = $null
    $done = Wait-True { $script:trustWin = Find-Named $CT::Window $L.trustTitle; $script:trustWin -or (& $isWanted) } 8000
    if (-not $done) { Out-Result @{ ok = $false; code = 'ui-missing'; step = 'env-create-result' } }
    if ($script:trustWin) {
      if ($Trust -ne 1) { Out-Result @{ ok = $true; trustPending = $true } }
      # 和会话里的确认框一样，焦点不在按钮上时调用可能只是把焦点移过来，所以先放焦点、没反应再按一次
      $trusted = $false
      for ($i = 0; $i -lt 3 -and -not $trusted; $i++) {
        $btn = Find-Named $CT::Button $L.trustButton
        if ($btn) {
          try { $btn.SetFocus() } catch {}
          Start-Sleep -Milliseconds 300
          try { Press $btn 'invoke' } catch {}
        }
        $trusted = Wait-True { -not (Find-Named $CT::Window $L.trustTitle) } 2000
      }
      if (-not $trusted) { Out-Result @{ ok = $false; code = 'ui-missing'; step = 'trust' } }
    }
    # 从"文件夹：…"建的环境建好以后入口叫什么没试过（测试只走到"新建环境"框弹出为止，不真的建环境），对不上时把入口前后叫什么带回去
    if (-not (Wait-True $isWanted 5000)) { Out-Result @{ ok = $false; code = 'ui-missing'; step = 'env-confirm'; chip = (Encode $script:chip0); chipNow = (Encode (Get-ChipName)) } }
    Out-Result @{ ok = $true; trusted = [bool]$script:trustWin }
  }
  'checkdoc' {
    # 会话窗口里的页面标题是会话名（主窗口里是"会话名 - Claude Code"）。
    # Claude 会复用关掉后藏起来的窗口，有时窗口标题换成了会话名，页面却还停在别的内容上（docs/07 第 6 节）；
    # 长会话的页面也可能要加载一阵。所以：页面标题对上就成功；SettleMs 之后页面还显示着别的会话，算卡住（other）；
    # 一直没有像样的页面标题（还在加载，名字是空的或只是"Claude"）就等到 TimeoutMs（loading）。
    # 失败时把最后看到的页面标题带回去（seen，UTF-8 的 base64），被控端写进日志
    $t = Decode $Title
    $docCond = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Document)
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $seen = @()
    do {
      try {
        # 主窗口里有两层页面（底下一层是加载时的占位页，名字是空的），所以每个都看
        $names = @(foreach ($d in $win.FindAll($Scope::Descendants, $docCond)) { [string]$d.Current.Name })
        $seen = $names
        foreach ($n in $names) {
          if ($n -eq $t -or $n.StartsWith($t + ' - ')) { Out-Result @{ ok = $true; ms = $sw.ElapsedMilliseconds } }
        }
        $other = @($names | Where-Object { $_ -and $_ -ne 'Claude' })
        if ($other.Count -gt 0 -and $sw.ElapsedMilliseconds -ge $SettleMs) {
          Out-Result @{ ok = $false; code = 'stuck'; reason = 'other'; ms = $sw.ElapsedMilliseconds; seen = (Encode ($seen -join ' | ')) }
        }
      } catch {}
      Start-Sleep -Milliseconds 150
    } while ($sw.ElapsedMilliseconds -lt $TimeoutMs)
    Out-Result @{ ok = $false; code = 'stuck'; reason = 'loading'; ms = $sw.ElapsedMilliseconds; seen = (Encode ($seen -join ' | ')) }
  }
  'close' {
    Invoke-Step 'close' { Find-Named $CT::Button $L.close } $invoke 3000 | Out-Null
    Out-Result @{ ok = $true }
  }
  'sidebar' {
    # 手机新建会话的窗口开出来以后，侧边栏展开着就收起来一次（用户 2026-12-20 选的"自动收起"：只对手机新建的窗口、
    # 只在刚开出来时收一次，之后用户自己展开不管；打开已有会话的窗口不动）。Claude 19.39161 上实测（2026-12-20）：
    #   - 新会话窗口的侧边栏跟着窗口宽度走：窗口宽约 710 像素（100% 缩放）以上自己展开，以下自己收起；
    #     手机新建的窗口被平铺排到宽的位置上，侧边栏就展开着，看着像主窗口。"打开方式 > 新建窗口"开的会话窗口不这样，一直收着。
    #   - 展开着时收起一次，这个窗口就记住了，之后再变宽也不展开（只记在这个窗口里，主窗口和别的窗口不受影响）。
    #     收着时记不住：调收起报"状态不对"，先展开再马上收起也不算，窗口之后变宽照样展开。所以收着就不动。
    # 按钮是展开/收起那种，用收起；万一只能调用（主窗口里的同名按钮就是这样）就调用。按了以后等它变成"显示侧边栏"
    $script:side = $null
    if (-not (Wait-True { $script:side = Find-Named $CT::Button ($L.hideSidebar + $L.showSidebar); [bool]$script:side } $TimeoutMs)) {
      Out-Result @{ ok = $false; code = 'ui-missing'; step = 'sidebar' }
    }
    if ($L.hideSidebar -notcontains [string]$script:side.Current.Name) { Out-Result @{ ok = $true; already = $true } }
    $how = 'collapse'
    $p = $null
    try {
      if ($script:side.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) { $p.Collapse() }
      else { $how = 'invoke'; Press $script:side 'invoke' }
    } catch { $script:lastErr = [string]$_.Exception.Message }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    if (Wait-True { (Find-Named $CT::Button $L.showSidebar) -and -not (Find-Named $CT::Button $L.hideSidebar) } 3000) {
      Out-Result @{ ok = $true; collapsed = $true; how = $how; ms = $sw.ElapsedMilliseconds }
    }
    $r = @{ ok = $false; code = 'ui-missing'; step = 'sidebar-confirm'; how = $how }
    if ($script:lastErr) { $r.err = Encode (Limit-Text $script:lastErr 200) }
    Out-Result $r
  }
  'dialog' {
    # 桌面端自己弹的确认框在会话内容的最下面。Claude 6.28899 实测有两种样子，按钮都认调用：
    #   每次操作都问的（"允许 Claude 在 xxx 上执行 JavaScript？"）：一行里是"拒绝""允许一次"；
    #   第一次打开一个网站的（"允许 Claude 操作 https://xxx？"）：一行里是"拒绝""始终允许""更多允许选项"，
    #   "允许一次"收在"更多允许选项"的下拉里。
    # 框可能被滚到屏幕外，所以不要求在屏幕上；会话里以前的框答完就收起了，万一有几个，取最靠下的那个
    # Choice：allow 允许一次、deny 拒绝、always 始终允许（只有第二种框有这个按钮）
    if (@('allow', 'deny', 'always') -notcontains $Choice) { Out-Result @{ ok = $false; code = 'bad-args' } }
    $want = Decode $Expect
    $pair = {
      $anchor = $null
      $denies = @()
      $alwayses = @()
      foreach ($b in (Find-All $CT::Button)) {
        $c = $b.Current
        if (-not $c.IsEnabled) { continue }
        if (($L.allowOnce -contains $c.Name) -or ($L.moreAllow -contains $c.Name)) {
          if (-not $anchor -or $c.BoundingRectangle.Y -gt $anchor.Current.BoundingRectangle.Y) { $anchor = $b }
        } elseif ($L.deny -contains $c.Name) { $denies += $b }
        elseif ($L.alwaysAllow -contains $c.Name) { $alwayses += $b }
      }
      if (-not $anchor) { return $null }
      # 同一个框里的"拒绝"和"允许一次"（或"更多允许选项"）在同一行，"始终允许"有的话也在这一行
      $y = $anchor.Current.BoundingRectangle.Y
      $sameRow = { param($list) $list | Where-Object { [Math]::Abs($_.Current.BoundingRectangle.Y - $y) -lt 40 } | Select-Object -First 1 }
      $deny = & $sameRow $denies
      if (-not $deny) { return $null }
      $inMenu = $L.moreAllow -contains $anchor.Current.Name
      return @{ allow = $anchor; deny = $deny; always = (& $sameRow $alwayses); inMenu = $inMenu }
    }
    $found = $null
    if (-not (Wait-True { $script:found = & $pair; $null -ne $script:found } $TimeoutMs)) {
      Out-Result @{ ok = $false; code = 'ui-missing'; step = 'dialog-buttons' }
    }
    $found = $script:found
    # 框里的文字：从"允许一次"往上找，第一层带文字的就是这个框（标题、说明，一共几段）。
    # 只在文字很少的那几层里核对网站名：再往上是整段对话，里面别处也会出现网站名，不能拿来核对
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $txtCond = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Text)
    $text = ''
    $p = $found.allow
    for ($i = 0; $i -lt 8 -and $p; $i++) {
      $p = $walker.GetParent($p)
      if (-not $p) { break }
      $parts = @(foreach ($t in $p.FindAll($Scope::Descendants, $txtCond)) { [string]$t.Current.Name })
      if ($parts.Count -eq 0) { continue }
      if ($parts.Count -gt 12) { break }
      $text = ($parts -join '')
      if (-not $want -or $text.Contains($want)) { break }
    }
    $seen = if ($text.Length -gt 300) { $text.Substring(0, 300) } else { $text }
    if ($want -and -not $text.Contains($want)) {
      Out-Result @{ ok = $false; code = 'mismatch'; seen = (Encode $seen) }
    }
    $btn = switch ($Choice) { 'allow' { $found.allow } 'always' { $found.always } default { $found.deny } }
    # 要"始终允许"，但这个框上没有这个按钮（每次操作都问的那种框不给长期授权）
    if (-not $btn) { Out-Result @{ ok = $false; code = 'ui-missing'; step = 'dialog-always'; seen = (Encode $seen) } }
    $viaMenu = ($Choice -eq 'allow') -and $found.inMenu
    $hadFocus = $false
    try { $hadFocus = [bool]$btn.Current.HasKeyboardFocus } catch {}
    if ($Probe -eq 1) { Out-Result @{ ok = $true; probe = $true; focused = $hadFocus; menu = [bool]$found.inMenu; always = [bool]$found.always; seen = (Encode $seen) } }
    # 实测（2026-11-21，用户在手机上连着答了 3 个框，每个都要选两次）：焦点不在按钮上时，"调用"只是把焦点移过来，
    # 框没有反应；焦点已经在按钮上时再调用才算点了。所以先把焦点放上去、等一下再调用。
    # 这样还没反应的话，被控端过两秒看桌面端日志里没有结果，会再来一次（dialogwatch.js）
    if (-not $hadFocus) {
      try { $btn.SetFocus() } catch {}
      Start-Sleep -Milliseconds 400
    }
    if ($viaMenu) {
      # "允许一次"在"更多允许选项"的下拉里：展开，再按里面的那一项。
      # 这条路写的时候没能在真框上试（替用户按批准框被 Claude Code 的安全检查拦下了，只能等用户自己在手机上选），
      # 所以找那一项时不挑它是哪种控件（菜单项、单选项……），名字对、可用、能调用就行
      try { Press $btn 'expand' } catch { Out-Result @{ ok = $false; code = 'ui-missing'; step = 'dialog-press' } }
      $findItem = {
        foreach ($n in $L.allowOnce) {
          $cond = New-Object System.Windows.Automation.PropertyCondition($AE::NameProperty, $n)
          foreach ($e in $win.FindAll($Scope::Descendants, $cond)) {
            $c = $e.Current
            if (-not $c.IsEnabled -or $c.ControlType -eq $CT::Text) { continue }
            $pp = $null
            if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pp)) { return $e }
          }
        }
        return $null
      }
      $script:item = $null
      if (-not (Wait-True { $script:item = & $findItem; $null -ne $script:item } 4000)) {
        # 没找到：把下拉里看到的东西带回去（被控端写进日志），再把下拉收起来，别让它一直开着
        $names = @()
        foreach ($t in @($CT::MenuItem, $CT::ListItem, $CT::RadioButton)) {
          foreach ($e in (Find-All $t)) { $names += [string]$e.Current.Name }
        }
        try { $btn.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Collapse() } catch {}
        $list = ($names -join ' | ')
        if ($list.Length -gt 300) { $list = $list.Substring(0, 300) }
        Out-Result @{ ok = $false; code = 'ui-missing'; step = 'dialog-menu'; seen = (Encode $list) }
      }
      try { Press $script:item 'invoke' } catch { Out-Result @{ ok = $false; code = 'ui-missing'; step = 'dialog-menu-press' } }
      Out-Result @{ ok = $true; focused = $hadFocus; menu = $true; seen = (Encode $seen) }
    }
    try { Press $btn 'invoke' } catch { Out-Result @{ ok = $false; code = 'ui-missing'; step = 'dialog-press' } }
    Out-Result @{ ok = $true; focused = $hadFocus; menu = $false; seen = (Encode $seen) }
  }
  'sidecard' {
    # 认哪张卡片、按哪个按钮见 Select-CardButton。
    # 会话接着往下走，卡片滚远了，Claude 就不把它画出来（2026-12-22 实测，十分钟后就找不到了），要翻页才有；
    # 所以找了一会儿没有就用界面自动化的滚动接口翻到最底下，再一页一页往上翻，按完（或者翻到头没找到）翻回原来的地方
    if (@('start', 'here', 'dismiss') -notcontains $Choice) { Out-Result @{ ok = $false; code = 'bad-args' } }
    $want = Decode $Title
    if (-not $want) { Out-Result @{ ok = $false; code = 'bad-args' } }
    $findCard = {
      $rows = @(foreach ($b in (Find-All $CT::Button)) {
        $c = $b.Current
        if ($c.BoundingRectangle.IsEmpty) { continue }
        @{ e = $b; name = [string]$c.Name; y = $c.BoundingRectangle.Y; on = $c.IsEnabled }
      })
      return Select-CardButton $rows $want $Choice
    }
    $sp = [System.Windows.Automation.ScrollPattern]
    # 会话内容那一块：能上下滚动的元素里最大的（整个页面的 Document 不算）
    $findPages = {
      $cond = New-Object System.Windows.Automation.PropertyCondition($AE::IsScrollPatternAvailableProperty, $true)
      $best = $null
      $size = 40000
      foreach ($e in $win.FindAll($Scope::Descendants, $cond)) {
        $r = $e.Current.BoundingRectangle
        if ($r.IsEmpty -or $e.Current.ControlType -eq $CT::Document -or $r.Width * $r.Height -le $size) { continue }
        $p = $e.GetCurrentPattern($sp::Pattern)
        if ($p.Current.VerticallyScrollable) { $best = $p; $size = $r.Width * $r.Height }
      }
      return $best
    }
    $hit = $null
    $step = 'card'
    $pages = $null
    $from = 0
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
      try {
        $found = & $findCard
        $hit = $found.hit
        if ($hit) { break }
        $step = $found.step
        if ($step -eq 'card-twins') { break }
        if ($step -eq 'card' -and $sw.ElapsedMilliseconds -gt 1000) {
          if (-not $pages) {
            $pages = & $findPages
            if ($pages) {
              $from = $pages.Current.VerticalScrollPercent
              $pages.SetScrollPercent($sp::NoScroll, 100)
            }
          } elseif ($pages.Current.VerticalScrollPercent -le 0) { break }
          else { $pages.Scroll([System.Windows.Automation.ScrollAmount]::NoAmount, [System.Windows.Automation.ScrollAmount]::LargeDecrement) }
        }
      } catch { $script:lastErr = [string]$_.Exception.Message }
      Start-Sleep -Milliseconds 250
    }
    $goBack = { if ($pages) { try { $pages.SetScrollPercent($sp::NoScroll, $from) } catch {} } }
    if (-not $hit) {
      & $goBack
      $r = @{ ok = $false; code = 'ui-missing'; step = $step }
      if ($script:lastErr) { $r.err = Encode (Limit-Text $script:lastErr 200) }
      Out-Result $r
    }
    $btn = $hit.e
    $hadFocus = $false
    try { $hadFocus = [bool]$btn.Current.HasKeyboardFocus } catch {}
    if ($Probe -eq 1) {
      & $goBack
      Out-Result @{ ok = $true; probe = $true; focused = $hadFocus; paged = [bool]$pages; seen = (Encode $hit.name) }
    }
    # 和确认框一样先把焦点放上去再调用（见上面 dialog 里的说明）
    if (-not $hadFocus) {
      try { $btn.SetFocus() } catch {}
      Start-Sleep -Milliseconds 400
    }
    $pressed = $false
    try { Press $btn 'invoke'; $pressed = $true } catch {}
    & $goBack
    if (-not $pressed) { Out-Result @{ ok = $false; code = 'ui-missing'; step = 'card-press' } }
    Out-Result @{ ok = $true; focused = $hadFocus; paged = [bool]$pages; seen = (Encode $hit.name) }
  }
}
