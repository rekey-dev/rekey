export const PRIMARY_METHODS: Array<{ key: string; label: string; hint: string }> = [
  {
    key: 'password',
    label: 'Email + password',
    hint: 'Sign-up and sign-in with an email and password. Turn it off if customers only sign in with a provider.',
  },
  {
    key: 'magic_link',
    label: 'Magic link',
    hint: 'A one-click link sent by email. Without a sender under Settings, Email sending, the token is returned to your server to send.',
  },
];
