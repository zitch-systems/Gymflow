// The Flow JSON published to Meta.
//
// Kept in source (rather than pasted into Meta's builder) so it is reviewable,
// diffable, and deployable by script — scripts/whatsapp-flow.mjs uploads this
// exact object.
//
// SCOPE. This Flow does one thing: credentials. Sign in, sign up, and the
// one-time email verification that follows a sign-up. Everything else the
// channel offers — check-in, remaining days, packages, payment — is delivered
// as ordinary interactive messages, because a list of buttons in the thread is
// both simpler and more reliable than a form, and none of it needs a password
// field. A password does, which is precisely what a Flow is for: the input is
// masked, it never appears in the chat transcript, and it travels end-to-end
// encrypted to our endpoint instead of sitting in a message body forever.
//
// SCREENS
//   SIGN_IN       email + password
//   SIGN_UP       gym code + name + email + password + confirm password
//   VERIFY_EMAIL  the six-digit code emailed on sign-up
//   DONE          terminal
//
// Every screen carries an `error` string, bound to a TextBody the endpoint
// fills. Meta's inline `error_messages` mechanism only attaches to a named form
// field, and most of what can go wrong here is about the submission as a whole
// ("that gym code doesn't exist", "that email is already registered"), so one
// line for the whole screen is both simpler and clearer. That line, and the
// verify screen's notice, are hidden unless they have something to say:
// `visible` is bound to a boolean (`has_error`, `has_notice`) that
// withScreenFlags() derives from the string, because Meta's validator rejects
// a comparison expression such as `${data.error} != ''` there. Without it an
// empty TextBody still takes up a line, leaving a gap above the form.

export const FLOW_NAME = 'GymFlow Member Portal';

export const FLOW_CATEGORIES = ['SIGN_UP', 'SIGN_IN'] as const;

export const SCREEN = {
  signIn: 'SIGN_IN',
  signUp: 'SIGN_UP',
  verifyEmail: 'VERIFY_EMAIL',
  done: 'DONE',
} as const;

export const flowJson = {
  version: '7.1',
  // Must match FLOW_DATA_API_VERSION in flow-crypto.ts — this is what makes the
  // Flow talk to our endpoint instead of running entirely on-device.
  data_api_version: '3.0',
  // Meta's validator rejects a route that reverses one already declared: with
  // SIGN_IN -> SIGN_UP present, SIGN_UP -> SIGN_IN is a "backward route" and is
  // refused. Only forward edges may be listed. Getting from sign-up back to
  // sign-in is therefore the WhatsApp back arrow's job, not a link of ours —
  // which is also why SIGN_UP carries no "already have an account?" link.
  routing_model: {
    [SCREEN.signIn]: [SCREEN.signUp, SCREEN.verifyEmail, SCREEN.done],
    [SCREEN.signUp]: [SCREEN.verifyEmail],
    [SCREEN.verifyEmail]: [SCREEN.done],
    [SCREEN.done]: [],
  },
  screens: [
    {
      id: SCREEN.signIn,
      title: 'Sign in',
      data: {
        gym_name: { type: 'string', __example__: 'your gym' },
        error: { type: 'string', __example__: '' },
        has_error: { type: 'boolean', __example__: false },
      },
      layout: {
        type: 'SingleColumnLayout',
        children: [
          {
            type: 'TextHeading',
            text: 'Sign in to ${data.gym_name}',
          },
          {
            type: 'TextBody',
            text: 'Use the same email and password you use in the GymFlow app.',
          },
          {
            type: 'TextBody',
            text: '${data.error}',
            'font-weight': 'bold',
            visible: '${data.has_error}',
          },
          {
            type: 'Form',
            name: 'signin_form',
            children: [
              {
                type: 'TextInput',
                name: 'email',
                label: 'Email address',
                'input-type': 'email',
                required: true,
              },
              {
                type: 'TextInput',
                name: 'password',
                label: 'Password',
                'input-type': 'password',
                required: true,
              },
              {
                type: 'EmbeddedLink',
                text: 'New here? Create an account',
                'on-click-action': {
                  name: 'navigate',
                  next: { type: 'screen', name: SCREEN.signUp },
                  payload: {},
                },
              },
              {
                type: 'Footer',
                label: 'Sign in',
                'on-click-action': {
                  name: 'data_exchange',
                  payload: {
                    intent: 'signin',
                    email: '${form.email}',
                    password: '${form.password}',
                  },
                },
              },
            ],
          },
        ],
      },
    },
    {
      id: SCREEN.signUp,
      title: 'Create account',
      data: {
        gym_code: { type: 'string', __example__: '' },
        error: { type: 'string', __example__: '' },
        has_error: { type: 'boolean', __example__: false },
      },
      layout: {
        type: 'SingleColumnLayout',
        children: [
          {
            type: 'TextHeading',
            text: 'Create your GymFlow account',
          },
          {
            type: 'TextBody',
            text: 'One account works here, in the GymFlow app, and on the web.',
          },
          {
            type: 'TextBody',
            text: '${data.error}',
            'font-weight': 'bold',
            visible: '${data.has_error}',
          },
          {
            type: 'Form',
            name: 'signup_form',
            children: [
              {
                type: 'TextInput',
                name: 'gym_code',
                label: 'Gym code',
                'helper-text': 'Ask your gym, or check your invite',
                // No `init-value`: Meta's schema rejects it on TextInput, so a
                // gym code carried in from the deep link cannot be prefilled.
                'input-type': 'text',
                required: true,
              },
              {
                type: 'TextInput',
                name: 'full_name',
                label: 'Full name',
                'input-type': 'text',
                required: true,
              },
              {
                type: 'TextInput',
                name: 'email',
                label: 'Email address',
                'helper-text': 'We email you here to confirm it',
                'input-type': 'email',
                required: true,
              },
              {
                type: 'TextInput',
                name: 'password',
                label: 'Password',
                'helper-text': 'At least 8 characters',
                'input-type': 'password',
                required: true,
              },
              {
                type: 'TextInput',
                name: 'confirm_password',
                label: 'Confirm password',
                'input-type': 'password',
                required: true,
              },
              {
                type: 'Footer',
                label: 'Create account',
                'on-click-action': {
                  name: 'data_exchange',
                  payload: {
                    intent: 'signup',
                    gym_code: '${form.gym_code}',
                    full_name: '${form.full_name}',
                    email: '${form.email}',
                    password: '${form.password}',
                    confirm_password: '${form.confirm_password}',
                  },
                },
              },
            ],
          },
        ],
      },
    },
    {
      id: SCREEN.verifyEmail,
      title: 'Confirm your email',
      data: {
        email: { type: 'string', __example__: 'you@example.com' },
        error: { type: 'string', __example__: '' },
        has_error: { type: 'boolean', __example__: false },
        notice: { type: 'string', __example__: '' },
        has_notice: { type: 'boolean', __example__: false },
      },
      layout: {
        type: 'SingleColumnLayout',
        children: [
          {
            type: 'TextHeading',
            text: 'Check your email',
          },
          // Identical for a new and an already-registered address (see the
          // privacy note in lib/whatsapp/auth.ts), so it must be true for both:
          // a new address gets a code, a registered one an "already have an
          // account" email with no code.
          {
            type: 'TextBody',
            text: 'We’ve emailed ${data.email}.',
          },
          {
            type: 'TextBody',
            text: 'If it’s new to GymFlow, enter the 6-digit code from that email. The code expires in 15 minutes.',
          },
          {
            type: 'TextCaption',
            text: 'Already have an account? The email explains how to sign in instead.',
          },
          {
            type: 'TextBody',
            text: '${data.notice}',
            visible: '${data.has_notice}',
          },
          {
            type: 'TextBody',
            text: '${data.error}',
            'font-weight': 'bold',
            visible: '${data.has_error}',
          },
          {
            type: 'Form',
            name: 'verify_form',
            children: [
              {
                type: 'TextInput',
                name: 'code',
                label: '6-digit code',
                'input-type': 'passcode',
                required: true,
              },
              {
                type: 'EmbeddedLink',
                text: 'Send a new code',
                'on-click-action': {
                  name: 'data_exchange',
                  payload: { intent: 'resend_code' },
                },
              },
              {
                type: 'Footer',
                label: 'Confirm email',
                'on-click-action': {
                  name: 'data_exchange',
                  payload: { intent: 'verify_email', code: '${form.code}' },
                },
              },
            ],
          },
        ],
      },
    },
    {
      id: SCREEN.done,
      title: 'All set',
      terminal: true,
      success: true,
      data: {
        headline: { type: 'string', __example__: 'You are in' },
        detail: { type: 'string', __example__: 'Your membership is active.' },
      },
      layout: {
        type: 'SingleColumnLayout',
        children: [
          { type: 'TextHeading', text: '${data.headline}' },
          { type: 'TextBody', text: '${data.detail}' },
          {
            type: 'Form',
            name: 'done_form',
            children: [
              {
                type: 'Footer',
                label: 'Back to chat',
                'on-click-action': {
                  name: 'complete',
                  payload: {},
                },
              },
            ],
          },
        ],
      },
    },
  ],
} as const;

/**
 * Adds the booleans the Flow's `visible` conditions read: `has_error` beside
 * `error`, `has_notice` beside `notice`. Every payload that opens or answers a
 * screen goes through this, so a screen never sees one without the other.
 */
export function withScreenFlags<T extends Record<string, unknown>>(data: T): T & { has_error?: boolean; has_notice?: boolean } {
  return {
    ...data,
    ...('error' in data ? { has_error: typeof data.error === 'string' && data.error.trim() !== '' } : {}),
    ...('notice' in data ? { has_notice: typeof data.notice === 'string' && data.notice.trim() !== '' } : {}),
  };
}

export type FlowIntent = 'signin' | 'signup' | 'verify_email' | 'resend_code';
