import type { downloads as source } from '../en-US/downloads';
import type { SameKeys } from '../message';

export const downloads = {
  'downloads.title': 'Downloads',
  'downloads.clear': 'Limpar lista',
  'downloads.empty': 'Os arquivos que você baixar aparecem aqui.',
  'downloads.progress': '{received} de {total} · {percent}%',
  'downloads.state.cancelled': 'cancelado',
  'downloads.state.interrupted': 'interrompido',
  'downloads.state.paused': 'em pausa',
  'downloads.open': 'Abrir',
  'downloads.showInFolder': 'Mostrar na pasta',
  'downloads.cancel': 'Cancelar',
  'downloads.remove': 'Remover da lista',

  'downloads.warning.unmarked': 'Não foi possível marcar este arquivo como baixado da internet. O Windows não vai avisar antes de abri-lo.',
  'downloads.toast.done': '{filename} foi baixado',
  'downloads.toast.doneUnmarked': '{filename} foi baixado, mas não foi possível marcá-lo como vindo da internet',
  'downloads.toast.privateUnmarked': 'Não foi possível marcar um download como vindo da internet',
} satisfies SameKeys<typeof source>;
