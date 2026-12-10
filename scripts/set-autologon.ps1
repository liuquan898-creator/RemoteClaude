# 把这台 Windows 设成"开机自动登录"（或关掉、或查看现状）。
# 配合被控端的 lockOnBoot（被控端 0.9.46 起）：电脑重启后 Windows 自动登录，被控端一启动就锁屏，
# 这样不用有人在电脑前输密码，手机也能连上。
#
# 用法（开启和关闭要用户自己运行、自己输密码，会弹 UAC 要管理员权限；AI 会话只许运行 -Status、-SelfTest、-NoElevate）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\set-autologon.ps1             开启自动登录（会让你输密码）
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\set-autologon.ps1 -Status     只看现状，不改任何东西，不要管理员
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\set-autologon.ps1 -Disable    关掉自动登录，删掉存的密码
# 测试用：
#   -SelfTest   只读自检（编译接口、用一个不存在的账户试登录、试打开 LSA），不改任何东西，不要管理员
#   -NoElevate  不是管理员时不弹 UAC，只说"需要管理员"并以 1 退出
# 其他：
#   -KeepHelloOnly  开启时不问、不动"仅允许 Windows Hello 登录"开关（DevicePasswordLessBuildVersion）。
#                   不带它时，这个开关开着（值为 2）会在写入前问你要不要关掉，你按键同意才关。
#   -TargetUser 内部用：普通窗口重新以管理员启动本脚本时，把发起者的用户名传过去
#
# 密码存在哪：和 netplwiz、Sysinternals Autologon 一样，存成 LSA 机密（LsaStorePrivateData，名字 DefaultPassword），
# 注册表里不放明文密码。
# 写入前先验证密码：先用 LogonUser；它验证不了时（微软账户上常见 1314，缺 SE_TCB_NAME 特权）
# 改走 Secondary Logon 服务（CreateProcessWithLogonW 启动一个马上退出的隐藏 cmd）。
# 验证用的"用户名 + 域"就是要写进注册表的那一对：微软账户找到邮箱时先验（邮箱，MicrosoftAccount），
# 再验（用户名，电脑名）；本地账户或找不到邮箱时只验（用户名，电脑名）。谁先验证通过就写谁。
# 密码明确不对就什么都不写；两种办法都验证不了时，问你是否仍然写入（默认否）。
# 密码只在内存里，用完清零；不写磁盘、不写日志、不显示、不放进命令行参数或环境变量。
#
# 代价：
#   - 有管理员权限的程序能把 LSA 机密读出来，也就是能拿到你的登录密码（微软账户就是微软账户的密码）。
#   - 自动登录后靠被控端去锁屏；被控端没起来（没装好、启动失败、lockOnBoot 没开）时，电脑会一直停在已登录、没锁屏的桌面。
#
# 退出码：0 成功；1 需要管理员 / 取消了 UAC；2 密码验证没过；3 写入或核对失败。
# 本文件必须存成 UTF-8 带 BOM，并且能在 Windows PowerShell 5.1 下运行。
[CmdletBinding(PositionalBinding = $false)]
param(
  [switch]$Disable,
  [switch]$Status,
  [switch]$NoElevate,
  [switch]$SelfTest,
  [switch]$KeepHelloOnly,
  [string]$TargetUser = ''
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$WinlogonPath = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
$PasswordLessPath = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device'
$SecretName = 'DefaultPassword'
$MaxAttempts = 3

# 以管理员重新启动后（带了 -TargetUser），做完或出错都停住，让用户看到结果
$script:PauseAtEnd = $PSBoundParameters.ContainsKey('TargetUser')

function Exit-Script([int]$Code) {
  if ($script:PauseAtEnd) {
    Write-Host ''
    try { [void](Read-Host '按回车关闭这个窗口') } catch { }
  }
  exit $Code
}

# ---------- 调用 Windows 接口 ----------
$source = @'
using System;
using System.Runtime.InteropServices;

public static class RcAutoLogon {
  [StructLayout(LayoutKind.Sequential)]
  public struct LSA_UNICODE_STRING {
    public ushort Length;
    public ushort MaximumLength;
    public IntPtr Buffer;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct LSA_OBJECT_ATTRIBUTES {
    public int Length;
    public IntPtr RootDirectory;
    public IntPtr ObjectName;
    public uint Attributes;
    public IntPtr SecurityDescriptor;
    public IntPtr SecurityQualityOfService;
  }

  public const uint POLICY_GET_PRIVATE_INFORMATION = 0x00000004;
  public const uint POLICY_CREATE_SECRET = 0x00000020;
  public const uint STATUS_OBJECT_NAME_NOT_FOUND = 0xC0000034;
  public const int LOGON32_LOGON_INTERACTIVE = 2;
  public const int LOGON32_PROVIDER_DEFAULT = 0;

  [DllImport("advapi32.dll")]
  static extern uint LsaOpenPolicy(IntPtr SystemName, ref LSA_OBJECT_ATTRIBUTES ObjectAttributes, uint DesiredAccess, out IntPtr PolicyHandle);
  [DllImport("advapi32.dll")]
  static extern uint LsaStorePrivateData(IntPtr PolicyHandle, ref LSA_UNICODE_STRING KeyName, IntPtr PrivateData);
  [DllImport("advapi32.dll")]
  static extern uint LsaRetrievePrivateData(IntPtr PolicyHandle, ref LSA_UNICODE_STRING KeyName, out IntPtr PrivateData);
  [DllImport("advapi32.dll")]
  static extern uint LsaClose(IntPtr PolicyHandle);
  [DllImport("advapi32.dll")]
  static extern uint LsaFreeMemory(IntPtr Buffer);
  [DllImport("advapi32.dll")]
  public static extern int LsaNtStatusToWinError(uint Status);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "LogonUserW")]
  static extern bool LogonUserW(string lpszUsername, string lpszDomain, IntPtr lpszPassword, int dwLogonType, int dwLogonProvider, out IntPtr phToken);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hObject);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessWithLogonW(string lpUsername, string lpDomain, IntPtr lpPassword, uint dwLogonFlags,
    string lpApplicationName, System.Text.StringBuilder lpCommandLine, uint dwCreationFlags, IntPtr lpEnvironment,
    string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

  // 后备验证：通过 Secondary Logon 服务（seclogon）用这对用户名 + 域 + 密码启动一个马上退出的隐藏进程。
  // dwLogonFlags 用 0（不加载配置文件），不用 LOGON_NETCREDENTIALS_ONLY（那个不验证密码）。
  // 成功返回 0，失败返回 Win32 错误码。启动出来的进程最多等 15 秒，句柄都关掉。
  public static int TryCreateProcessWithLogon(string user, string domain, IntPtr password) {
    string sys = Environment.GetFolderPath(Environment.SpecialFolder.System);
    string exe = System.IO.Path.Combine(sys, "cmd.exe");
    System.Text.StringBuilder cmd = new System.Text.StringBuilder("\"" + exe + "\" /c exit");
    STARTUPINFO si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.dwFlags = 0x00000001;          // STARTF_USESHOWWINDOW
    si.wShowWindow = 0;               // SW_HIDE
    PROCESS_INFORMATION pi;
    const uint CREATE_NO_WINDOW = 0x08000000;
    bool ok = CreateProcessWithLogonW(user, domain, password, 0, exe, cmd, CREATE_NO_WINDOW, IntPtr.Zero, sys, ref si, out pi);
    int err = ok ? 0 : Marshal.GetLastWin32Error();
    if (ok) {
      if (pi.hProcess != IntPtr.Zero) { WaitForSingleObject(pi.hProcess, 15000); CloseHandle(pi.hProcess); }
      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      return 0;
    }
    return err == 0 ? -1 : err;
  }

  // 用户名 + 域 + 密码（指向 UTF-16 的非托管内存）试一次交互式登录。成功返回 0，失败返回 Win32 错误码。
  public static int TryLogon(string user, string domain, IntPtr password) {
    IntPtr token;
    bool ok = LogonUserW(user, domain, password, LOGON32_LOGON_INTERACTIVE, LOGON32_PROVIDER_DEFAULT, out token);
    int err = ok ? 0 : Marshal.GetLastWin32Error();
    if (token != IntPtr.Zero) CloseHandle(token);
    if (ok) return 0;
    return err == 0 ? -1 : err;
  }

  // 打开本机 LSA 策略。返回 NTSTATUS，成功时 handle 非零。
  public static uint OpenPolicy(uint access, out IntPtr handle) {
    LSA_OBJECT_ATTRIBUTES attrs = new LSA_OBJECT_ATTRIBUTES();
    attrs.Length = Marshal.SizeOf(typeof(LSA_OBJECT_ATTRIBUTES));
    handle = IntPtr.Zero;
    return LsaOpenPolicy(IntPtr.Zero, ref attrs, access, out handle);
  }

  public static uint ClosePolicy(IntPtr handle) {
    if (handle == IntPtr.Zero) return 0;
    return LsaClose(handle);
  }

  static LSA_UNICODE_STRING MakeKey(string name, out IntPtr buf) {
    buf = Marshal.StringToHGlobalUni(name);
    LSA_UNICODE_STRING s = new LSA_UNICODE_STRING();
    s.Buffer = buf;
    s.Length = (ushort)(name.Length * 2);
    s.MaximumLength = (ushort)(name.Length * 2 + 2);
    return s;
  }

  // 存机密。password 为 IntPtr.Zero 时删除这个机密。chars 是密码的字符数。返回 NTSTATUS。
  public static uint StoreSecret(IntPtr policy, string keyName, IntPtr password, int chars) {
    IntPtr keyBuf;
    LSA_UNICODE_STRING key = MakeKey(keyName, out keyBuf);
    IntPtr dataPtr = IntPtr.Zero;
    try {
      if (password != IntPtr.Zero) {
        LSA_UNICODE_STRING data = new LSA_UNICODE_STRING();
        data.Buffer = password;
        data.Length = (ushort)(chars * 2);
        data.MaximumLength = (ushort)(chars * 2);
        dataPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(LSA_UNICODE_STRING)));
        Marshal.StructureToPtr(data, dataPtr, false);
      }
      return LsaStorePrivateData(policy, ref key, dataPtr);
    } finally {
      if (dataPtr != IntPtr.Zero) {
        // 只清掉结构体本身（里面是指针和长度），密码缓冲区由调用方清零释放
        Marshal.WriteInt64(dataPtr, 0);
        if (IntPtr.Size == 8) Marshal.WriteInt64(dataPtr, 8, 0);
        Marshal.FreeHGlobal(dataPtr);
      }
      Marshal.FreeHGlobal(keyBuf);
    }
  }

  // 机密在不在：返回 NTSTATUS（0 = 在，STATUS_OBJECT_NAME_NOT_FOUND = 不在），nonEmpty 表示内容长度大于 0。不返回内容。
  public static uint SecretExists(IntPtr policy, string keyName, out bool nonEmpty) {
    nonEmpty = false;
    IntPtr keyBuf;
    LSA_UNICODE_STRING key = MakeKey(keyName, out keyBuf);
    IntPtr outPtr = IntPtr.Zero;
    try {
      uint st = LsaRetrievePrivateData(policy, ref key, out outPtr);
      if (st == 0 && outPtr != IntPtr.Zero) {
        LSA_UNICODE_STRING data = (LSA_UNICODE_STRING)Marshal.PtrToStructure(outPtr, typeof(LSA_UNICODE_STRING));
        nonEmpty = data.Length > 0;
        if (data.Buffer != IntPtr.Zero && data.Length > 0) {
          for (int i = 0; i < data.Length; i++) Marshal.WriteByte(data.Buffer, i, 0);
        }
      }
      return st;
    } finally {
      if (outPtr != IntPtr.Zero) LsaFreeMemory(outPtr);
      Marshal.FreeHGlobal(keyBuf);
    }
  }
}
'@

$script:CompileError = $null
try {
  if (-not ('RcAutoLogon' -as [type])) { Add-Type -TypeDefinition $source -Language CSharp }
} catch {
  $script:CompileError = $_.Exception.Message
}

# ---------- 小工具 ----------
function Test-IsAdmin {
  $id = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  $p = New-Object System.Security.Principal.WindowsPrincipal($id)
  return $p.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-CurrentSamName {
  $name = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  $i = $name.IndexOf('\')
  if ($i -ge 0) { return $name.Substring($i + 1) }
  return $name
}

function Get-StatusText([uint32]$NtStatus) {
  $win = [RcAutoLogon]::LsaNtStatusToWinError($NtStatus)
  return ('NTSTATUS 0x{0:X8}，Win32 错误码 {1}' -f $NtStatus, $win)
}

function Get-LogonErrorText([int]$Code) {
  switch ($Code) {
    1326 { return '用户名或密码不对' }
    1327 { return '账户有限制（例如不允许空密码、只能在某些时间登录）' }
    1385 { return '这个账户没有"在本机登录"的权限' }
    1909 { return '账户被锁定了（失败次数太多），等一会儿再试' }
    1330 { return '密码已过期' }
    1331 { return '账户已停用' }
    1907 { return '密码必须先改掉才能登录' }
    1314 { return '缺少所需的特权（验证微软账户密码要 SE_TCB_NAME，管理员也没有），这个办法验证不了' }
    1058 { return 'Secondary Logon 服务被禁用了，这个办法验证不了' }
    default {
      $m = (New-Object System.ComponentModel.Win32Exception($Code)).Message
      return "其他错误：$m"
    }
  }
}

# 账户受限一类的错误：不算"密码不对"，也不算"验证不了"
$RestrictedCodes = @(1327, 1385, 1330, 1907, 1909, 1331)

function Get-ResultKind([int]$Code) {
  if ($Code -eq 0) { return 'ok' }
  if ($Code -eq 1326) { return 'wrong' }
  if ($RestrictedCodes -contains $Code) { return 'restricted' }
  return 'unknown'
}

# 验一对"用户名 + 域"：先 LogonUserW；验证不了（例如微软账户要 SE_TCB_NAME 特权时的 1314）再走 Secondary Logon。
# 返回 @{ Kind = ok|wrong|restricted|unknown; Code = 最后的错误码; Detail = 给人看的说明 }
function Test-OnePair([string]$User, [string]$Domain, [IntPtr]$Password) {
  $c1 = [RcAutoLogon]::TryLogon($User, $Domain, $Password)
  $k1 = Get-ResultKind $c1
  if ($k1 -ne 'unknown') {
    if ($k1 -eq 'ok') { return @{ Kind = $k1; Code = 0; Detail = 'LogonUser 验证通过' } }
    return @{ Kind = $k1; Code = $c1; Detail = "LogonUser 错误码 $c1" }
  }
  $c2 = [RcAutoLogon]::TryCreateProcessWithLogon($User, $Domain, $Password)
  $k2 = Get-ResultKind $c2
  $why = "LogonUser 验证不了（错误码 $c1：$(Get-LogonErrorText $c1)）"
  if ($k2 -eq 'ok') { return @{ Kind = $k2; Code = 0; Detail = "$why，改用 Secondary Logon 验证通过" } }
  return @{ Kind = $k2; Code = $c2; Detail = "$why，改用 Secondary Logon 再验，错误码 $c2" }
}

function Open-Winlogon([bool]$Writable) {
  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
  $key = $base.OpenSubKey($WinlogonPath, $Writable)
  if ($null -eq $key) { throw "打不开注册表 HKLM\$WinlogonPath" }
  return $key
}

function Get-RegValue($Key, [string]$Name) {
  if ($Key.GetValueNames() -contains $Name) { return [string]$Key.GetValue($Name) }
  return $null
}

function Format-Val($v) {
  if ($null -eq $v) { return '（没有）' }
  return "`"$v`""
}

function Get-PasswordLessVersion {
  try {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
    $k = $base.OpenSubKey($PasswordLessPath, $false)
    if ($null -eq $k) { return $null }
    $v = $k.GetValue('DevicePasswordLessBuildVersion')
    $k.Close()
    return $v
  } catch { return $null }
}

# 账户类型：返回 'MicrosoftAccount'、'Local'，查不到返回 $null
function Get-AccountSource([string]$Sam) {
  try {
    $u = Get-LocalUser -Name $Sam -ErrorAction Stop
    return [string]$u.PrincipalSource
  } catch { return $null }
}

function Get-AccountSid([string]$Sam) {
  try {
    $acct = New-Object System.Security.Principal.NTAccount($env:COMPUTERNAME, $Sam)
    return $acct.Translate([System.Security.Principal.SecurityIdentifier]).Value
  } catch { return $null }
}

# 微软账户的邮箱：从 HKEY_USERS\<SID>\Software\Microsoft\IdentityCRL\UserExtendedProperties 的子键名读。
# 只有恰好一个像邮箱的子键时才用；读不到（用户没登录、配置文件没加载、多个）返回 $null。
function Get-MicrosoftAccountEmail([string]$Sid) {
  if (-not $Sid) { return $null }
  try {
    $users = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::Users, [Microsoft.Win32.RegistryView]::Registry64)
    $k = $users.OpenSubKey("$Sid\Software\Microsoft\IdentityCRL\UserExtendedProperties", $false)
    if ($null -eq $k) { return $null }
    $names = @($k.GetSubKeyNames() | Where-Object { $_ -match '^[^@\s\\]+@[^@\s\\]+\.[^@\s\\]+$' })
    $k.Close()
    if ($names.Count -eq 1) { return $names[0] }
    return $null
  } catch { return $null }
}

function Get-AccountTypeText($src) {
  if ($src -eq 'MicrosoftAccount') { return '微软账户' }
  if ($src -eq 'Local') { return '本地账户' }
  if ($null -eq $src) { return '查不到' }
  return [string]$src
}

# LSA 机密在不在（要管理员）。返回 'yes' / 'no' / 'error:...'
function Get-SecretState {
  $h = [IntPtr]::Zero
  $st = [RcAutoLogon]::OpenPolicy([RcAutoLogon]::POLICY_GET_PRIVATE_INFORMATION, [ref]$h)
  if ($st -ne 0) { return ('error:打开 LSA 失败，' + (Get-StatusText $st)) }
  try {
    $nonEmpty = $false
    $st = [RcAutoLogon]::SecretExists($h, $SecretName, [ref]$nonEmpty)
    if ($st -eq 0) { if ($nonEmpty) { return 'yes' } else { return 'empty' } }
    if ($st -eq [RcAutoLogon]::STATUS_OBJECT_NAME_NOT_FOUND) { return 'no' }
    return ('error:读取 LSA 机密失败，' + (Get-StatusText $st))
  } finally {
    [void][RcAutoLogon]::ClosePolicy($h)
  }
}

# ---------- -Status ----------
function Invoke-Status {
  $sam = $TargetUser
  if (-not $sam) { $sam = Get-CurrentSamName }
  $key = Open-Winlogon $false
  try {
    $auto = Get-RegValue $key 'AutoAdminLogon'
    $user = Get-RegValue $key 'DefaultUserName'
    $domain = Get-RegValue $key 'DefaultDomainName'
    $hasPlain = ($key.GetValueNames() -contains 'DefaultPassword')
    $count = Get-RegValue $key 'AutoLogonCount'
  } finally { $key.Close() }

  Write-Host '自动登录现状（只读，没改任何东西）'
  Write-Host "  电脑名：$env:COMPUTERNAME"
  Write-Host "  当前用户：$sam（$(Get-AccountTypeText (Get-AccountSource $sam))）"
  Write-Host "  AutoAdminLogon：$(Format-Val $auto)$(if ($auto -eq '1') { '  = 开着' } else { '  = 没开' })"
  Write-Host "  DefaultUserName：$(Format-Val $user)"
  Write-Host "  DefaultDomainName：$(Format-Val $domain)"
  Write-Host "  注册表里的明文 DefaultPassword：$(if ($hasPlain) { '有（不安全，建议用本脚本重设或 -Disable 删掉）' } else { '没有' })"
  Write-Host "  AutoLogonCount：$(Format-Val $count)"
  $pl = Get-PasswordLessVersion
  $plText = Format-Val $pl
  if ($pl -eq 2) { $plText += '  = "仅允许 Windows Hello 登录"开着' }
  elseif ($pl -eq 0) { $plText += '  = 关着' }
  Write-Host "  DevicePasswordLessBuildVersion：$plText"

  if (Test-IsAdmin) {
    if ($script:CompileError) {
      Write-Host "  LSA 机密 DefaultPassword：查不了（接口编译失败：$($script:CompileError)）"
    } else {
      $s = Get-SecretState
      if ($s -eq 'yes') { Write-Host '  LSA 机密 DefaultPassword：有' }
      elseif ($s -eq 'empty') { Write-Host '  LSA 机密 DefaultPassword：有，但是空的' }
      elseif ($s -eq 'no') { Write-Host '  LSA 机密 DefaultPassword：没有' }
      else { Write-Host "  LSA 机密 DefaultPassword：查不了（$($s.Substring(6))）" }
    }
  } else {
    Write-Host '  LSA 机密 DefaultPassword：不是管理员，查不了（以管理员运行 -Status 才能看）'
  }
  return 0
}

# ---------- -SelfTest ----------
function Invoke-SelfTest {
  Write-Host '自检（只读，不改任何东西）'
  Write-Host "  PowerShell 版本：$($PSVersionTable.PSVersion)（$($PSVersionTable.PSEdition)），$(if ([Environment]::Is64BitProcess) { '64 位' } else { '32 位' })进程"
  Write-Host "  是不是管理员：$(if (Test-IsAdmin) { '是' } else { '不是' })"
  if ($script:CompileError) {
    Write-Host "  [失败] 编译接口：$($script:CompileError)"
    return 3
  }
  Write-Host '  [通过] 编译接口（LogonUserW、LsaOpenPolicy、LsaStorePrivateData 等）'

  $fake = 'rc-no-such-user-test'
  $exists = $true
  try { [void](Get-LocalUser -Name $fake -ErrorAction Stop) } catch { $exists = $false }
  if ($exists) {
    Write-Host "  [跳过] 本机居然有账户 $fake，为了不影响它，不试登录"
  } else {
    $ss = New-Object System.Security.SecureString
    foreach ($c in 'not-a-real-password'.ToCharArray()) { $ss.AppendChar($c) }
    $ss.MakeReadOnly()
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToGlobalAllocUnicode($ss)
    try {
      $code = [RcAutoLogon]::TryLogon($fake, $env:COMPUTERNAME, $ptr)
      $code2 = [RcAutoLogon]::TryCreateProcessWithLogon($fake, $env:COMPUTERNAME, $ptr)
    } finally {
      [Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode($ptr)
      $ss.Dispose()
    }
    if ($code -eq 0) {
      Write-Host "  [异常] 用不存在的账户 $fake 登录居然成功了"
    } else {
      $mark = '[通过]'
      if ($code -ne 1326) { $mark = '[注意]' }
      Write-Host "  $mark LogonUser（不存在的账户 $fake）失败，错误码 $code：$(Get-LogonErrorText $code)（预期 1326）"
    }
    if ($code2 -eq 0) {
      Write-Host "  [异常] 后备办法 Secondary Logon（CreateProcessWithLogonW）用不存在的账户 $fake 居然启动成功了"
    } else {
      $mark = '[通过]'
      if ($code2 -ne 1326) { $mark = '[注意]' }
      Write-Host "  $mark 后备办法 Secondary Logon（CreateProcessWithLogonW，不存在的账户 $fake）失败，错误码 $code2：$(Get-LogonErrorText $code2)（预期 1326）"
    }
  }

  $h = [IntPtr]::Zero
  $st = [RcAutoLogon]::OpenPolicy([RcAutoLogon]::POLICY_CREATE_SECRET, [ref]$h)
  if ($st -eq 0) {
    Write-Host '  [结果] LsaOpenPolicy（POLICY_CREATE_SECRET）成功（是管理员时是正常的），已关闭句柄，没存任何东西'
  } else {
    $win = [RcAutoLogon]::LsaNtStatusToWinError($st)
    $note = ''
    if ($win -eq 5) { $note = '  = 拒绝访问（不是管理员时是正常的）' }
    Write-Host ("  [结果] LsaOpenPolicy（POLICY_CREATE_SECRET）返回 NTSTATUS 0x{0:X8}，Win32 错误码 {1}{2}" -f $st, $win, $note)
  }
  $cs = [RcAutoLogon]::ClosePolicy($h)
  if ($h -ne [IntPtr]::Zero) { Write-Host ('  LsaClose 返回 0x{0:X8}' -f $cs) }

  $sam = Get-CurrentSamName
  $sid = Get-AccountSid $sam
  $src = Get-AccountSource $sam
  Write-Host "  当前用户 $sam：$(Get-AccountTypeText $src)，SID $(if ($sid) { '查到了' } else { '查不到' })"
  if ($src -eq 'MicrosoftAccount') {
    $mail = Get-MicrosoftAccountEmail $sid
    Write-Host "  微软账户邮箱（IdentityCRL\UserExtendedProperties）：$(if ($mail) { '找到了（不显示）' } else { '没找到，开启时只用 用户名 + 电脑名 验证' })"
  }
  try {
    $k = Open-Winlogon $false
    $k.Close()
    Write-Host '  [通过] 能读 64 位注册表的 Winlogon 键'
  } catch {
    Write-Host "  [失败] 读 Winlogon 键：$($_.Exception.Message)"
  }
  return 0
}

# ---------- 提权 ----------
function Invoke-Elevate {
  if ($NoElevate) {
    Write-Host '需要管理员权限：这一步要改 HKLM 注册表和 LSA。请用管理员身份运行（不加 -NoElevate 会自动弹 UAC）。'
    return 1
  }
  $sam = Get-CurrentSamName
  $args2 = '-NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '"'
  if ($Disable) { $args2 += ' -Disable' }
  if ($KeepHelloOnly) { $args2 += ' -KeepHelloOnly' }
  $args2 += ' -TargetUser "' + $sam + '"'
  Write-Host '需要管理员权限，马上会弹出 UAC 确认框，请点"是"。之后在新弹出的窗口里继续。'
  try {
    $p = Start-Process -FilePath 'powershell.exe' -ArgumentList $args2 -Verb RunAs -PassThru
    # 先取一次句柄，否则 5.1 里进程退出后 ExitCode 可能是空的
    $null = $p.Handle
    $p.WaitForExit()
  } catch {
    Write-Host '没拿到管理员权限（UAC 被取消，或者没法弹 UAC），什么都没改。'
    return 1
  }
  $code = $null
  try { $code = $p.ExitCode } catch { }
  if ($null -eq $code) {
    Write-Host '没取到管理员窗口的结果，请看那个窗口里的说明，或运行 -Status 查看。'
    return 3
  }
  switch ($code) {
    0 { Write-Host '管理员窗口里已经做完了。' }
    1 { Write-Host '管理员窗口没正常做完（退出码 1），请看那个窗口里的说明。' }
    2 { Write-Host '管理员窗口里密码验证没过，什么都没写。' }
    default { Write-Host "管理员窗口里写入或核对失败（退出码 $code），请看那个窗口里的说明。" }
  }
  return $code
}

# ---------- -Disable ----------
function Invoke-Disable {
  $key = Open-Winlogon $true
  try {
    $oldAuto = Get-RegValue $key 'AutoAdminLogon'
    Write-Host "改之前：AutoAdminLogon=$(Format-Val $oldAuto)，DefaultUserName=$(Format-Val (Get-RegValue $key 'DefaultUserName'))，DefaultDomainName=$(Format-Val (Get-RegValue $key 'DefaultDomainName'))"
    $key.SetValue('AutoAdminLogon', '0', [Microsoft.Win32.RegistryValueKind]::String)
    if ($key.GetValueNames() -contains 'DefaultPassword') {
      $key.DeleteValue('DefaultPassword', $false)
      Write-Host '已删掉注册表里的明文 DefaultPassword。'
    }
  } finally { $key.Close() }
  Write-Host 'AutoAdminLogon 已设为 "0"。'

  $h = [IntPtr]::Zero
  $st = [RcAutoLogon]::OpenPolicy([RcAutoLogon]::POLICY_CREATE_SECRET, [ref]$h)
  if ($st -ne 0) {
    Write-Host "打开 LSA 失败，存的密码没删掉：$(Get-StatusText $st)"
    return 3
  }
  try {
    $st = [RcAutoLogon]::StoreSecret($h, $SecretName, [IntPtr]::Zero, 0)
  } finally { [void][RcAutoLogon]::ClosePolicy($h) }
  if ($st -eq 0) { Write-Host '已删掉 LSA 里存的密码（DefaultPassword）。' }
  elseif ($st -eq [RcAutoLogon]::STATUS_OBJECT_NAME_NOT_FOUND) { Write-Host 'LSA 里本来就没有存密码。' }
  else {
    Write-Host "删 LSA 里存的密码失败：$(Get-StatusText $st)"
    return 3
  }

  $key = Open-Winlogon $false
  try {
    $ok = ((Get-RegValue $key 'AutoAdminLogon') -eq '0') -and -not ($key.GetValueNames() -contains 'DefaultPassword')
  } finally { $key.Close() }
  $s = Get-SecretState
  if (-not $ok -or ($s -ne 'no')) {
    Write-Host "核对没通过：AutoAdminLogon 或明文密码或 LSA 机密还在（LSA：$s）。"
    return 3
  }
  Write-Host ''
  Write-Host '自动登录已经关掉。重启后会停在登录界面，要有人输密码或 PIN。'
  if ((Get-PasswordLessVersion) -ne 2) {
    Write-Host '"仅允许对此设备上的 Microsoft 账户使用 Windows Hello 登录"现在是关着的（本脚本 -Disable 不动它）。'
    Write-Host '想改回去：到 设置 > 账户 > 登录选项，打开这个开关。'
  }
  return 0
}

# ---------- 开启 ----------
function Invoke-Enable {
  $sam = $TargetUser
  if (-not $sam) { $sam = Get-CurrentSamName }
  $computer = $env:COMPUTERNAME
  $sid = Get-AccountSid $sam
  if (-not $sid) {
    Write-Host "本机找不到账户 $sam，什么都没改。"
    return 3
  }
  $src = Get-AccountSource $sam
  $isMsa = ($src -eq 'MicrosoftAccount')
  $mail = $null
  if ($isMsa) { $mail = Get-MicrosoftAccountEmail $sid }

  Write-Host "要设自动登录的账户：$sam（$(Get-AccountTypeText $src)），电脑名：$computer"
  # 微软账户找到邮箱时先验（邮箱，MicrosoftAccount）——教程里实际用通的写法；再验（SAM 名，电脑名）
  $candidates = @()
  if ($mail) { $candidates += @{ User = $mail; Domain = 'MicrosoftAccount' } }
  $candidates += @{ User = $sam; Domain = $computer }

  Write-Host ''
  if ($isMsa) {
    Write-Host '请输入这个账户的登录密码。这是微软账户：要输微软账户的密码（登录 outlook.com 那个），不是 PIN。'
  } else {
    Write-Host '请输入这个账户的登录密码（不是 PIN）。'
  }
  Write-Host "输入时屏幕上不显示。最多试 $MaxAttempts 次（输错会计入账户锁定次数）。"

  # 每输一次密码算一轮：同一个密码对每一对候选各验一次。只有"明确不对"才消耗重输机会。
  $chosen = $null
  $ss = $null
  $wrongCount = 0
  $emptyCount = 0
  while ($wrongCount -lt $MaxAttempts -and $emptyCount -lt $MaxAttempts) {
    if ($null -ne $ss) { $ss.Dispose(); $ss = $null }
    $ss = Read-Host -AsSecureString "密码（还能试 $($MaxAttempts - $wrongCount) 次）"
    if ($ss.Length -eq 0) {
      Write-Host '密码是空的。自动登录需要密码。'
      $emptyCount++
      continue
    }
    $results = @()
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToGlobalAllocUnicode($ss)
    try {
      foreach ($c in $candidates) {
        $r = Test-OnePair $c.User $c.Domain $ptr
        $r.Pair = $c
        $results += $r
        if ($r.Kind -eq 'ok') { $chosen = $c; break }
        if ($r.Kind -eq 'restricted' -and $r.Code -eq 1909) { break }
      }
    } finally {
      [Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode($ptr)
    }
    if ($null -ne $chosen) {
      $last = $results[$results.Count - 1]
      Write-Host "密码验证通过（$($chosen.Domain)\$($chosen.User)，$($last.Detail)）。"
      break
    }
    foreach ($r in $results) {
      $p = $r.Pair
      $label = '验证不了'
      if ($r.Kind -eq 'wrong') { $label = '密码不对' }
      elseif ($r.Kind -eq 'restricted') { $label = '账户受限，没通过' }
      Write-Host "  $label（$($p.Domain)\$($p.User)）：$($r.Detail)，$(Get-LogonErrorText $r.Code)"
    }
    $kinds = @($results | ForEach-Object { $_.Kind })
    if ($kinds -contains 'wrong') {
      $wrongCount++
      if ($wrongCount -lt $MaxAttempts) { Write-Host '密码不对，请重输。' }
      continue
    }
    if ($kinds -contains 'restricted') {
      $ss.Dispose()
      Write-Host ''
      Write-Host '这个账户现在登录受限（见上面的错误码），重输密码也没用，什么都没写。'
      return 2
    }
    # 全都"验证不了"：问用户
    Write-Host ''
    Write-Host '没法在这里验证密码（错误码见上面）。'
    Write-Host '仍然写入吗？写错的话重启后不会自动登录、会停在登录界面（远程连不上，要有人在电脑前登录）。'
    $ans = Read-Host '输入 y 继续写入，直接回车或其他任何输入都是不写'
    if ($null -ne $ans -and ($ans.Trim() -eq 'y' -or $ans.Trim() -eq 'Y')) {
      $chosen = $candidates[0]
      Write-Host "按你的选择，不验证直接写入（$($chosen.Domain)\$($chosen.User)）。"
      break
    }
    $ss.Dispose()
    Write-Host '好的，什么都没写。'
    return 2
  }
  if ($null -eq $chosen) {
    if ($null -ne $ss) { $ss.Dispose() }
    Write-Host ''
    Write-Host '密码验证没通过，什么都没写。'
    return 2
  }

  # "仅允许 Windows Hello 登录"开关
  $plBefore = Get-PasswordLessVersion
  if ($plBefore -eq 2 -and -not $KeepHelloOnly) {
    Write-Host ''
    Write-Host '这台电脑开着"为了提高安全性，仅允许对此设备上的 Microsoft 账户使用 Windows Hello 登录"。'
    Write-Host '有用户报告开着它自动登录不生效（不是微软的正式说法，不确定）。'
    Write-Host '关掉以后，登录界面上会多一个"用密码登录"的选项；PIN、人脸、指纹照常能用。'
    Write-Host '以后想改回去：到 设置 > 账户 > 登录选项，打开同一个开关。'
    # 不设默认值：只认明确的 y / yes / n / no，别的输入（包括直接回车）再问一遍
    $t = ''
    while ($true) {
      $ans = Read-Host '现在关掉吗？输入 y 关掉，输入 n 不动它'
      $t = ''
      if ($null -ne $ans) { $t = $ans.Trim().ToLower() }
      if ($t -eq 'y' -or $t -eq 'yes' -or $t -eq 'n' -or $t -eq 'no') { break }
      Write-Host '请输入 y 或 n。'
    }
    if ($t -eq 'y' -or $t -eq 'yes') {
      try {
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
        $pk = $base.CreateSubKey($PasswordLessPath)
        try { $pk.SetValue('DevicePasswordLessBuildVersion', 0, [Microsoft.Win32.RegistryValueKind]::DWord) } finally { $pk.Close() }
        if ((Get-PasswordLessVersion) -eq 0) {
          Write-Host '已关掉，原来是 2。'
        } else {
          Write-Host "写了但读回来不是 0（现在是 $(Format-Val (Get-PasswordLessVersion))），继续设自动登录。"
        }
      } catch {
        Write-Host "关这个开关失败：$($_.Exception.Message)。不影响后面，继续设自动登录。"
      }
    } else {
      Write-Host '不动它。'
    }
  }

  # 存 LSA 机密
  $h = [IntPtr]::Zero
  $st = [RcAutoLogon]::OpenPolicy([RcAutoLogon]::POLICY_CREATE_SECRET, [ref]$h)
  if ($st -ne 0) {
    $ss.Dispose()
    Write-Host "打开 LSA 失败，什么都没写：$(Get-StatusText $st)"
    return 3
  }
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToGlobalAllocUnicode($ss)
  try {
    $st = [RcAutoLogon]::StoreSecret($h, $SecretName, $ptr, $ss.Length)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode($ptr)
    [void][RcAutoLogon]::ClosePolicy($h)
    $ss.Dispose()
  }
  if ($st -ne 0) {
    Write-Host "把密码存进 LSA 失败，注册表没动：$(Get-StatusText $st)"
    return 3
  }
  Write-Host '密码已存成 LSA 机密（DefaultPassword）。'

  # 写注册表
  $key = Open-Winlogon $true
  try {
    Write-Host ''
    Write-Host '改之前的值（以后想手动改回去可以参考）：'
    Write-Host "  AutoAdminLogon=$(Format-Val (Get-RegValue $key 'AutoAdminLogon'))"
    Write-Host "  DefaultUserName=$(Format-Val (Get-RegValue $key 'DefaultUserName'))"
    Write-Host "  DefaultDomainName=$(Format-Val (Get-RegValue $key 'DefaultDomainName'))"
    $key.SetValue('DefaultUserName', [string]$chosen.User, [Microsoft.Win32.RegistryValueKind]::String)
    $key.SetValue('DefaultDomainName', [string]$chosen.Domain, [Microsoft.Win32.RegistryValueKind]::String)
    if ($key.GetValueNames() -contains 'DefaultPassword') {
      $key.DeleteValue('DefaultPassword', $false)
      Write-Host '  已删掉注册表里的明文 DefaultPassword。'
    }
    if ($key.GetValueNames() -contains 'AutoLogonCount') {
      $key.DeleteValue('AutoLogonCount', $false)
      Write-Host '  已删掉 AutoLogonCount（它会让自动登录用几次就自己关掉）。'
    }
    $key.SetValue('AutoAdminLogon', '1', [Microsoft.Win32.RegistryValueKind]::String)
  } catch {
    Write-Host "写注册表失败：$($_.Exception.Message)"
    return 3
  } finally { $key.Close() }

  # 读回核对
  $key = Open-Winlogon $false
  try {
    $problems = @()
    if ((Get-RegValue $key 'AutoAdminLogon') -ne '1') { $problems += 'AutoAdminLogon 不是 "1"' }
    if ((Get-RegValue $key 'DefaultUserName') -ne [string]$chosen.User) { $problems += 'DefaultUserName 对不上' }
    if ((Get-RegValue $key 'DefaultDomainName') -ne [string]$chosen.Domain) { $problems += 'DefaultDomainName 对不上' }
    if ($key.GetValueNames() -contains 'DefaultPassword') { $problems += '注册表里还有明文 DefaultPassword' }
    if ($key.GetValueNames() -contains 'AutoLogonCount') { $problems += '还有 AutoLogonCount' }
  } finally { $key.Close() }
  $s = Get-SecretState
  if ($s -ne 'yes') { $problems += "LSA 机密 DefaultPassword 核对不过（$s）" }
  if ($problems.Count -gt 0) {
    Write-Host ''
    Write-Host '读回核对没通过：'
    foreach ($p in $problems) { Write-Host "  - $p" }
    Write-Host '可以用 -Disable 关掉，再重新运行本脚本。'
    return 3
  }

  Write-Host ''
  Write-Host '读回核对通过：'
  Write-Host '  AutoAdminLogon="1"'
  Write-Host "  DefaultUserName=`"$($chosen.User)`""
  Write-Host "  DefaultDomainName=`"$($chosen.Domain)`""
  Write-Host '  注册表里没有明文密码；LSA 机密 DefaultPassword 在（内容不显示）'
  Write-Host ''
  Write-Host '已开启开机自动登录。下一步：'
  Write-Host '  1. 重启后 Windows 会自动登录这个账户；被控端配置里开着 lockOnBoot 的话，它一启动就会锁屏。'
  Write-Host '  2. 第一次重启请在人能碰到电脑的时候做：万一没自动登录，电脑会停在登录界面，手机连不上。'
  if ((Get-PasswordLessVersion) -eq 2) {
    Write-Host '  3. 这台电脑开着"仅允许 Windows Hello 登录"。如果重启后没有自动登录，到 设置 > 账户 > 登录选项，'
    Write-Host '     关掉"为了提高安全性，仅允许对此设备上的 Microsoft 账户使用 Windows Hello 登录"，再重启试试。'
  }
  Write-Host '  想关掉自动登录：powershell -NoProfile -ExecutionPolicy Bypass -File scripts\set-autologon.ps1 -Disable'
  return 0
}

# ---------- 入口 ----------
$code = 3
try {
  $modes = @($Disable, $Status, $SelfTest) | Where-Object { $_ }
  if ($modes.Count -gt 1) {
    Write-Host '-Disable、-Status、-SelfTest 只能选一个。'
    Exit-Script 3
  }
  if ($Status) {
    $code = Invoke-Status
  } elseif ($SelfTest) {
    $code = Invoke-SelfTest
  } else {
    if ($script:CompileError) {
      Write-Host "调用 Windows 接口的代码编译失败，什么都没改：$($script:CompileError)"
      Exit-Script 3
    }
    if (-not (Test-IsAdmin)) {
      $code = Invoke-Elevate
    } elseif ($Disable) {
      $code = Invoke-Disable
    } else {
      $code = Invoke-Enable
    }
  }
} catch {
  Write-Host "出错了：$($_.Exception.Message)"
  $code = 3
}
Exit-Script $code
