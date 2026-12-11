import type { permissions as source } from '../en-US/permissions';
import type { SameKeys } from '../message';

export const permissions = {
  'permissions.question': 'Permitir que “{host}” {what}?',
  'permissions.allow': 'Permitir',
  'permissions.deny': 'Não permitir',
  'permissions.remember': 'Lembrar minha decisão para este site',

  'permissions.what.camera': 'use a sua câmera',
  'permissions.what.microphone': 'use o seu microfone',
  'permissions.what.geolocation': 'saiba a sua localização',
  'permissions.what.notifications': 'mostre notificações',
  'permissions.what.clipboardRead': 'leia a área de transferência',
  'permissions.what.midi': 'use os seus dispositivos MIDI',
  'permissions.what.displayCapture': 'compartilhe a sua tela',
  'permissions.what.openExternal': 'abra outro aplicativo',
} satisfies SameKeys<typeof source>;
