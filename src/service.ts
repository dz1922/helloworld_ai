// The files that keep `hw watch` running as a service of the user: a systemd user unit, or a launchd LaunchAgent.
// Both are pure functions of one ServiceSpec, so tests check them without a service manager.

export type ServiceSpec = {
  address: string; // the account, which names the service: one per account
  argv: string[]; // node, hw and its arguments, each absolute where it is a path
  cwd: string;
  env: Record<string, string>;
};

export const unitName = (address: string) => `helloworld-${address}.service`;
export const launchdLabel = (address: string) => `helloworld.${address}`;

// Neither format can hold a line break in a value, and XML cannot hold most control characters at all.
function checked(spec: ServiceSpec, ...more: string[]) {
  for (const value of [...spec.argv, spec.cwd, ...Object.entries(spec.env).flat(), ...more]) {
    if (/[\x00-\x1f\x7f]/.test(value)) throw new Error(`a service cannot hold a line break or control character, as in ${JSON.stringify(value)}`);
  }
  return spec;
}

// systemd expands %-specifiers in every one of these settings, and $VAR in ExecStart's arguments; inside double quotes
// it reads C escapes, so a backslash and a double quote are escaped. WorkingDirectory takes the rest of its line as it
// is. The program's own path may hold neither a quote nor a backslash, escaped or not (systemd 252).
const specifiers = (text: string) => text.replaceAll('%', '%%');
const quoted = (text: string) => `"${text.replace(/[\\"]/g, '\\$&')}"`;

export function systemdUnit(spec: ServiceSpec): string {
  const { address, argv, cwd, env } = checked(spec);
  const [program, ...args] = argv;
  if (/["'\\]/.test(program)) throw new Error(`systemd cannot start a program whose path holds a quote or a backslash: ${JSON.stringify(program)}`);
  return [
    '[Unit]',
    `Description=helloworld: hw watch for ${address}`,
    '',
    '[Service]',
    `WorkingDirectory=${specifiers(cwd)}`,
    `ExecStart=${[quoted(specifiers(program)), ...args.map((arg) => quoted(specifiers(arg).replaceAll('$', '$$$$')))].join(' ')}`,
    ...Object.entries(env).map(([name, value]) => `Environment=${quoted(specifiers(`${name}=${value}`))}`),
    // watch exits 0 when stopped, and anything else is a failure worth another try.
    'Restart=on-failure',
    'RestartSec=30',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

const xml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
const string = (text: string) => `<string>${xml(text)}</string>`;

// KeepAlive with SuccessfulExit false starts the job again only when it fails, and ThrottleInterval spaces the
// starts 30 s apart. launchd writes what the job prints to `log`.
export function launchdPlist(spec: ServiceSpec, log: string): string {
  const { address, argv, cwd, env } = checked(spec, log);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key>${string(launchdLabel(address))}`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...argv.map((arg) => `    ${string(arg)}`),
    '  </array>',
    `  <key>WorkingDirectory</key>${string(cwd)}`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...Object.entries(env).map(([name, value]) => `    <key>${xml(name)}</key>${string(value)}`),
    '  </dict>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
    '  <key>ThrottleInterval</key><integer>30</integer>',
    `  <key>StandardOutPath</key>${string(log)}`,
    `  <key>StandardErrorPath</key>${string(log)}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}
