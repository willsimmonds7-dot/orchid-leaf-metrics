/**
 * Sign in.
 *
 * The only screen in the app that cannot work offline, and it says so rather
 * than letting a grower discover it by watching a spinner in a greenhouse. See
 * sync/auth.ts for why that is a property of passwords and not a gap.
 *
 * Two things are deliberate and would look like omissions:
 *
 * **No "remember me".** The session is always persisted and nothing expires it
 * on a timer, so a device signed in once stays signed in until someone taps
 * Sign out. That is what makes an offline day possible. A checkbox offering to
 * persist would be offering something already unconditional, and unchecking it
 * would break the bench.
 *
 * **No sign-up, and no password reset link.** Accounts are created by an
 * administrator, because an account is only useful once it is attached to an
 * organisation and a self-serve account would authenticate and then be refused
 * at the first capture. The screen says who to ask instead of linking somewhere
 * that cannot help.
 *
 * The handover refusal — signing in over someone else's unsent captures — is
 * rendered here at full length rather than as a toast. It is the one message in
 * this app that asks a person to go and find a colleague, and it has to survive
 * being read twice.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { signIn } from '../sync/auth';
import type { Handover } from '../sync/handover';

export function SignInScreen({ onSignedIn }: { onSignedIn: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<Handover | null>(null);
  const [online, setOnline] = useState(navigator.onLine);
  // The double-submit guard is a ref, not the `busy` state. `busy` is captured
  // in the submit callback's closure, and the callback is only rebuilt after a
  // render; a second Enter arriving in the same tick as the first reads the
  // stale `false` and fires a second `signInWithPassword`. Two sign-ins racing
  // each other both write sessions and both evaluate the handover rules against
  // a queue that the other one is changing — and Supabase counts both against
  // the rate limit that locks the account.
  const inFlight = useRef(false);

  // The offline notice is live, not read once on mount. A grower who opens the
  // app in a greenhouse and walks towards the office should see the form become
  // usable rather than have to guess when to retry.
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  const submit = useCallback(
    async (e: React.FormEvent) => {
      // A real <form> with a submit handler, so the on-screen keyboard shows
      // "Go" and Enter from the password field works. Both matter on a phone
      // held in one hand.
      e.preventDefault();
      if (inFlight.current) return;
      inFlight.current = true;
      setBusy(true);
      setProblem(null);
      setRefusal(null);
      try {
        const r = await signIn(email, password);
        if (r.ok) {
          onSignedIn();
          return;
        }
        if (r.kind === 'handover') setRefusal(r.refusal);
        else setProblem(r.message);
      } catch (err: any) {
        setProblem(`Sign-in failed: ${err?.message ?? 'unknown error'}`);
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
    },
    [email, password, onSignedIn],
  );

  const canSubmit = email.trim().length > 0 && password.length > 0 && !busy;

  return (
    <div className="scroll">
      <h2 style={{ fontSize: 22, fontWeight: 700, margin: '8px 0 4px' }}>Sign in</h2>
      <p style={{ fontSize: 14, lineHeight: '20px', color: 'var(--muted)', margin: '0 0 20px' }}>
        Signing in is the only part of this app that needs a connection. After it, the phone records
        and measures offline for the rest of the day and sends everything when it next finds signal.
      </p>

      {!online && (
        <div className="card warn" style={{ marginBottom: 16 }}>
          <p style={{ margin: 0, fontSize: 13.5, lineHeight: '19px' }}>
            This phone has no connection right now, so signing in will not work yet. Nothing already
            captured is affected — it is stored here and waiting.
          </p>
        </div>
      )}

      <form onSubmit={submit}>
        <Field
          label="Email"
          value={email}
          onChange={setEmail}
          type="email"
          autoComplete="username"
          inputMode="email"
        />
        <Field
          label="Password"
          value={password}
          onChange={setPassword}
          type="password"
          autoComplete="current-password"
        />

        <button className="btn-primary" type="submit" style={{ marginTop: 24 }} disabled={!canSubmit}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>

      {problem && (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}

      {refusal && refusal.kind !== 'ok' && (
        <div className="card warn" style={{ marginTop: 20 }} role="alert">
          <h3 style={{ fontSize: 15, fontWeight: 600, margin: '0 0 6px', color: 'var(--bad-ink)' }}>
            {refusal.kind === 'no_org' ? 'Account not set up yet' : 'This phone is not free yet'}
          </h3>
          <p style={{ margin: 0, fontSize: 13.5, lineHeight: '19px', color: 'var(--ink)' }}>
            {refusal.message}
          </p>
          {refusal.kind !== 'no_org' && (
            <p style={{ margin: '10px 0 0', fontSize: 12.5, lineHeight: '18px', color: 'var(--hint)' }}>
              Nothing has been lost and nothing has been signed in. The photographs are safe on this
              phone and will send as soon as the person who took them signs in here.
            </p>
          )}
        </div>
      )}

      <p className="foot" style={{ marginTop: 28 }}>
        Accounts are created by your administrator, not here — an account only works once it has been
        attached to an organisation, so there is nothing a sign-up form on this screen could finish.
        If you cannot get in, ask them to check your account rather than retrying: too many attempts
        will lock it.
      </p>
    </div>
  );
}

function Field(props: {
  label: string;
  value: string;
  onChange: (t: string) => void;
  type: string;
  autoComplete: string;
  inputMode?: 'email';
}) {
  return (
    <div style={{ marginBottom: 14 }}>
      <label
        style={{
          display: 'block',
          fontSize: 12.5,
          fontWeight: 600,
          color: 'var(--muted)',
          marginBottom: 6,
        }}
      >
        {props.label}
        <input
          value={props.value}
          onChange={(e) => props.onChange(e.target.value)}
          type={props.type}
          // Named so the browser and the phone's password manager can fill it.
          // Without `autoComplete` iOS offers nothing, and a shared bench phone
          // where the password must be typed by hand every morning is a phone
          // where the password ends up written on the case.
          autoComplete={props.autoComplete}
          inputMode={props.inputMode}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          required
          style={{
            display: 'block',
            width: '100%',
            marginTop: 6,
            fontSize: 17,
            fontWeight: 400,
            color: 'var(--ink)',
            padding: '12px',
            background: 'var(--card)',
            border: '1px solid var(--line)',
            borderRadius: 8,
            outline: 'none',
          }}
        />
      </label>
    </div>
  );
}
