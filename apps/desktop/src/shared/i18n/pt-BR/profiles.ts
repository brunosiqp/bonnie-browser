import type { profiles as source } from '../en-US/profiles';
import type { SameKeys } from '../message';

export const profiles = {
  'profiles.title': 'Perfis',
  'profiles.note': 'Cada perfil guarda seu próprio histórico, favoritos, senhas, cookies e extensões, e abre em janelas próprias.',
  'profiles.defaultName': 'Pessoal',
  'profiles.thisWindow': 'Esta janela',
  'profiles.open': 'Abrir',
  'profiles.remove': 'Remover',
  'profiles.remove.confirm': 'Remover o perfil “{name}” e tudo o que está guardado nele? Não é possível desfazer.',
  'profiles.namePlaceholder': 'Nome do novo perfil',
  'profiles.add': 'Adicionar perfil',
  'profiles.created': 'Perfil {name} criado.',

  'profiles.error.nameRequired': 'Dê um nome ao perfil.',
  'profiles.error.nameTaken': 'Já existe um perfil com esse nome.',
  'profiles.error.notFound': 'Perfil não encontrado.',
  'profiles.error.firstProfile': 'O primeiro perfil não pode ser removido.',
  'profiles.error.current': 'Troque de perfil antes de remover este.',
  'profiles.error.running': 'Feche antes as janelas deste perfil.',
} satisfies SameKeys<typeof source>;
