import type { passwords as source } from '../en-US/passwords';
import type { SameKeys } from '../message';

export const passwords = {
  'passwords.title': 'Senhas',
  'passwords.importCsv': 'Importar CSV…',
  'passwords.imported': { one: '{count} senha importada.', other: '{count} senhas importadas.' },
  'passwords.note':
    'As senhas são criptografadas neste dispositivo com uma chave protegida pela sua conta do Windows. Para trazer as senhas de outro navegador, exporte-as de lá para um arquivo CSV e importe o arquivo aqui.',
  'passwords.empty': 'As senhas salvas aparecem aqui.',
  'passwords.show': 'Mostrar senha',
  'passwords.delete': 'Excluir senha',
  'passwords.import.dialogTitle': 'Importar senhas',

  'passwords.vault.reset': 'Não foi possível abrir o cofre de senhas, e ele foi recriado do zero. Os arquivos anteriores ficaram guardados ao lado dele para análise.',
  'passwords.vault.unprotected': 'A chave do cofre de senhas está guardada sem a proteção do sistema operacional neste dispositivo, porque nenhum serviço de criptografia está disponível.',
  'passwords.vault.resetNotice': 'Não foi possível abrir o cofre de senhas, e ele foi recriado. Veja os detalhes em Senhas.',
  'passwords.vault.unprotectedNotice': 'As senhas salvas não estão protegidas pelo sistema operacional neste dispositivo. Veja os detalhes em Senhas.',

  'passwords.prompt.save': 'Salvar senha',
  'passwords.prompt.update': 'Atualizar senha',
  'passwords.prompt.notNow': 'Agora não',
  'passwords.prompt.never': 'Nunca para este site',
  'passwords.prompt.saveQuestion': 'Salvar esta senha para “{host}”?',
  'passwords.prompt.updateQuestion': 'Atualizar a senha salva para “{host}”?',
  'passwords.prompt.account': 'Conta: {username}',
  'passwords.prompt.encrypted': 'A senha será criptografada neste dispositivo.',
} satisfies SameKeys<typeof source>;
