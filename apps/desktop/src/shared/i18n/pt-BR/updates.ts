import type { updates as source } from '../en-US/updates';
import type { SameKeys } from '../message';

export const updates = {
  'updates.label': 'Atualizações',
  'updates.version': 'Versão {version}',
  'updates.download': 'Baixar a {version}',
  'updates.restart': 'Reiniciar para atualizar',
  'updates.check': 'Buscar atualizações',

  'updates.state.checking': 'verificando',
  'updates.state.available': 'disponível',
  'updates.state.downloading': 'baixando',
  'updates.state.ready': 'pronta',
  'updates.state.upToDate': 'em dia',
  'updates.state.error': 'erro',
  'updates.state.unsupported': 'indisponível',

  'updates.unsupported': 'As atualizações chegam pela versão instalada.',
  'updates.unavailable': 'As atualizações não estão disponíveis nesta compilação.',
  'updates.restartToFinish': 'Reinicie o Bonnie para concluir a atualização.',
  'updates.upToDate': 'O Bonnie está atualizado.',
  'updates.downloading': 'A versão {version} está sendo baixada e será instalada quando você sair.',
  'updates.portableAvailable': 'A versão {version} está disponível. A versão portátil não se atualiza sozinha: baixe o novo arquivo.',
  'updates.checkFailed': 'Não foi possível buscar atualizações: {reason}',
  'updates.toast.available': 'O Bonnie {version} está disponível. Abra os Ajustes para baixá-lo.',
} satisfies SameKeys<typeof source>;
