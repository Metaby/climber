import { execFileSync } from "node:child_process";

/**
 * The system's way of writing dates and times (its region settings), not VS Code's display
 * language: VS Code in English on a German Windows still writes 17:54, not 5:54 PM.
 */
export interface TimeFormat { locale?: string; hour12?: boolean }

const run = (cmd: string, args: string[]): string => {
  try { return execFileSync(cmd, args, { encoding: "utf8", timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; }
};
const valid = (tag: string | undefined): string | undefined => {
  if (!tag) return undefined;
  try { return Intl.getCanonicalLocales(tag.replace(/_/g, "-").replace(/[.@].*$/, ""))[0]; } catch { return undefined; }
};
const hour12Of = (locale: string | undefined) => (locale ? new Intl.DateTimeFormat(locale, { hour: "numeric" }).resolvedOptions().hour12 : undefined);

export function systemTimeFormat(): TimeFormat {
  if (process.platform === "win32") {
    // Region settings: the locale, and the short time pattern the user chose ("HH:mm" = 24 hours).
    const out = run("reg", ["query", "HKCU\\Control Panel\\International"]);
    const val = (name: string) => new RegExp(`^\\s*${name}\\s+REG_SZ\\s+(.*)$`, "mi").exec(out)?.[1]?.trim();
    const locale = valid(val("LocaleName"));
    const short = val("sShortTime");
    return { locale, hour12: short ? !/H/.test(short) : hour12Of(locale) };
  }
  if (process.platform === "darwin") {
    const locale = valid(run("defaults", ["read", "-g", "AppleLocale"]).trim());
    const force24 = run("defaults", ["read", "-g", "AppleICUForce24HourTime"]).trim();
    const force12 = run("defaults", ["read", "-g", "AppleICUForce12HourTime"]).trim();
    return { locale, hour12: force24 === "1" ? false : force12 === "1" ? true : hour12Of(locale) };
  }
  const locale = valid(process.env.LC_ALL || process.env.LC_TIME || process.env.LANG);
  return { locale, hour12: hour12Of(locale) };
}

/** Options for toLocale*String with the system's format. */
export function localeArgs(tf: TimeFormat): [string[], { hour12?: boolean }] {
  return [tf.locale ? [tf.locale] : [], tf.hour12 === undefined ? {} : { hour12: tf.hour12 }];
}
