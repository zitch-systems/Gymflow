import { randomUUID } from 'node:crypto';

// A small in-memory stand-in for Supabase Auth with email confirmation on, as it
// is on the live project. The behaviour that matters was checked against the
// real server (GoTrue 2.176): signing up again before confirming keeps the first
// attempt's password and details and replaces the link; the right password on an
// unconfirmed account answers `email_not_confirmed`; a metadata key set to null
// is removed.

type Meta = Record<string, unknown>;
export type Account = {
  id: string; email: string; password: string | null; user_metadata: Meta; app_metadata: Meta;
  email_confirmed_at: string | null; created_at: string;
};
type Failure = { message: string; code?: string; status?: number };

export function fakeAuth(onNewAccount: (account: Account) => void = () => {}) {
  const accounts: Account[] = [];
  /** Every link that was emailed. Only the newest one to an address works. */
  const links: { to: string; token: string; used?: boolean }[] = [];
  const failing = new Map<string, Failure>();
  /** Who is signed in here. */
  let current: Account | null = null;

  const nobody = { user: null, session: null };
  const refuse = (code: string, status = 400) => ({ data: nobody, error: { code, status, message: code } });
  const failed = (method: string) => {
    const error = failing.get(method);
    return error && { data: nobody, error };
  };
  const merge = (into: Meta, values: Meta = {}) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === null) delete into[key]; else into[key] = value;
    }
  };
  const byEmail = (email: string) => accounts.find((a) => a.email === email.trim().toLowerCase());
  const user = (a: Account) => ({ ...a, user_metadata: { ...a.user_metadata }, app_metadata: { ...a.app_metadata }, identities: [{}] });
  const sendLink = (a: Account) => links.push({ to: a.email, token: randomUUID() });
  const add = (values: Partial<Account> & { email: string }): Account => {
    const account = {
      id: randomUUID(), password: null, user_metadata: {}, app_metadata: {}, email_confirmed_at: null, created_at: new Date().toISOString(), ...values,
    };
    accounts.push(account);
    onNewAccount(account);
    return account;
  };

  return {
    accounts, links, byEmail, add,
    /** Make a method fail. Without a status: no answer came back. */
    fail: (method: string, error: Failure = { message: 'fetch failed', status: 0 }) => { failing.set(method, error); },
    heal() { failing.clear(); },
    linkFor: (email: string) => [...links].reverse().find((l) => l.to === email)!.token,
    reset() { accounts.length = 0; links.length = 0; failing.clear(); current = null; },

    /** What a browser, or an app, can do. */
    client: {
      async signUp({ email, password, options }: { email: string; password: string; options?: { data?: Meta } }) {
        const error = failed('signUp');
        if (error) return error;
        const old = byEmail(email);
        if (old?.email_confirmed_at) return { data: { user: { id: randomUUID(), identities: [] }, session: null }, error: null };
        const account = old ?? add({ email: email.trim().toLowerCase(), password, user_metadata: { ...options?.data } });
        sendLink(account);
        return { data: { user: user(account), session: null }, error: null };
      },
      async signInWithPassword({ email, password }: { email: string; password: string }) {
        const error = failed('signInWithPassword');
        if (error) return error;
        const account = byEmail(email);
        if (!account || account.password !== password) return refuse('invalid_credentials');
        if (!account.email_confirmed_at) return refuse('email_not_confirmed');
        current = account;
        return { data: { user: user(account), session: { access_token: account.id } }, error: null };
      },
      async verifyOtp({ token_hash }: { token_hash: string }) {
        const error = failed('verifyOtp');
        if (error) return error;
        const link = links.find((l) => l.token === token_hash);
        if (!link || link.used || [...links].reverse().find((l) => l.to === link.to) !== link) return refuse('otp_expired', 403);
        link.used = true;
        current = byEmail(link.to)!;
        current.email_confirmed_at = new Date().toISOString();
        return { data: { user: user(current), session: { access_token: current.id } }, error: null };
      },
      async updateUser({ password }: { password: string }) {
        const error = failed('updateUser');
        if (error) return error;
        if (!current) return refuse('session_not_found', 403);
        current.password = password;
        return { data: { user: user(current) }, error: null };
      },
      async getUser() { return current ? { data: { user: user(current) }, error: null } : refuse('session_not_found', 403); },
      async signOut(options?: { scope?: string }) { if (options?.scope !== 'others') current = null; return { error: null }; },
    },

    /** What only our server can do. */
    admin: {
      async createUser({ email, password, email_confirm, user_metadata = {}, app_metadata = {} }: { email: string; password?: string; email_confirm?: boolean; user_metadata?: Meta; app_metadata?: Meta }) {
        const error = failed('createUser');
        if (error) return error;
        if (byEmail(email)) return refuse('email_exists', 422);
        const account = add({
          email: email.trim().toLowerCase(), password: password ?? null, user_metadata: { ...user_metadata }, app_metadata: { ...app_metadata },
          email_confirmed_at: email_confirm ? new Date().toISOString() : null,
        });
        return { data: { user: user(account) }, error: null };
      },
      async getUserById(id: string) {
        const account = accounts.find((a) => a.id === id);
        return failed('getUserById') ?? (account ? { data: { user: user(account) }, error: null } : refuse('user_not_found', 404));
      },
      async updateUserById(id: string, values: { password?: string; email_confirm?: boolean; user_metadata?: Meta; app_metadata?: Meta }) {
        const error = failed('updateUserById');
        if (error) return error;
        const account = accounts.find((a) => a.id === id);
        if (!account) return refuse('user_not_found', 404);
        if (values.password) account.password = values.password;
        if (values.email_confirm) account.email_confirmed_at ??= new Date().toISOString();
        merge(account.user_metadata, values.user_metadata);
        merge(account.app_metadata, values.app_metadata);
        return { data: { user: user(account) }, error: null };
      },
    },
  };
}
