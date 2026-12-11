import type { history as source } from '../en-US/history';
import type { SameKeys } from '../message';

export const history = {
  'history.title': 'Histórico',
  'history.search': 'Pesquisar no histórico',
  'history.clear': 'Limpar histórico…',
  'history.clear.confirm': 'Limpar todo o histórico de navegação?',
  'history.empty': 'As páginas que você visitar aparecem aqui.',
  'history.noMatches': 'Nenhum resultado.',
  'history.remove': 'Remover do histórico',
} satisfies SameKeys<typeof source>;
