import type { userProfiles as source } from '../en-US/user-profiles';
import type { SameKeys } from '../message';

export const userProfiles = {
  'userProfiles.title': 'Perfis de usuário',
  'userProfiles.note':
    'Cada perfil de usuário guarda seu próprio histórico, favoritos, senhas, cookies, permissões de sites, lista de downloads, extensões e ajustes, e abre em janelas próprias. Perfis de usuário separam os dados; não os protegem de quem usa a mesma conta neste computador.',
  'userProfiles.defaultName': 'Pessoal',
  'userProfiles.thisWindow': 'Esta janela',
  'userProfiles.needsReview': 'Nome dado pelo Bonnie. Renomeie para deixar do seu jeito.',
  'userProfiles.openWindow': 'Abrir janela',
  'userProfiles.rename': 'Renomear',
  'userProfiles.save': 'Salvar',
  'userProfiles.cancel': 'Cancelar',
  'userProfiles.displayName': 'Nome',
  'userProfiles.username': 'Nome de usuário',
  'userProfiles.usernameOptional': 'Nome de usuário (opcional)',
  'userProfiles.usernameHint': 'Letras, números, ponto, hífen e sublinhado. Único neste computador.',
  'userProfiles.add': 'Adicionar perfil de usuário',
  'userProfiles.created': 'Perfil de usuário {name} criado.',

  'userProfiles.error.displayNameRequired': 'Dê um nome ao perfil de usuário.',
  'userProfiles.error.usernameRequired': 'Dê um nome de usuário ao perfil.',
  'userProfiles.error.usernameInvalid': 'O nome de usuário tem até 32 letras, números, pontos, hifens e sublinhados.',
  'userProfiles.error.usernameTaken': 'Outro perfil de usuário neste computador já usa esse nome de usuário.',
  'userProfiles.error.notFound': 'Perfil de usuário não encontrado.',
} satisfies SameKeys<typeof source>;
