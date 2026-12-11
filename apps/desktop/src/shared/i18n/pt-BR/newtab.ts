import type { newtab as source } from '../en-US/newtab';
import type { SameKeys } from '../message';

export const newtab = {
  'newtab.title': 'Página inicial',
  'newtab.private.heading': 'Navegação privativa',
  'newtab.private.text': 'O histórico, os cookies e os dados de sites desta janela são descartados quando você a fecha. Os downloads e os favoritos ficam guardados.',
  'newtab.favorites': 'Favoritos',
  'newtab.frequent': 'Mais visitados',
  'newtab.privacy': 'Relatório de privacidade',
  'newtab.readingList': 'Lista de leitura',

  'newtab.privacy.summary': 'Nos últimos {days} dias, o Bonnie impediu {trackers} de traçar o seu perfil em {sites}.',
  'newtab.privacy.trackers': { one: '{number} rastreador', other: '{number} rastreadores' },
  'newtab.privacy.sites': { one: '{number} site', other: '{number} sites' },
  'newtab.privacy.top': 'Mais contatados: {domains}.',
  'newtab.privacy.off': 'O bloqueio de rastreadores está desligado. Ligue-o nos Ajustes para ver o que é bloqueado.',

  'newtab.welcome': 'Boas-vindas ao Bonnie',
  'newtab.welcome.text': 'Os sites que você adicionar aos favoritos e visitar com frequência aparecem aqui.',
  'newtab.welcome.import': 'Importar de outro navegador',
  'newtab.welcome.default': 'Tornar o Bonnie o navegador padrão',

  'newtab.customize': 'Personalizar a página inicial',
  'newtab.background': 'Plano de fundo',
  'newtab.background.named': 'Plano de fundo {name}',
  'newtab.wallpaper.none': 'Nenhum',
  'newtab.wallpaper.aurora': 'Aurora',
  'newtab.wallpaper.dune': 'Duna',
  'newtab.wallpaper.tide': 'Maré',
  'newtab.wallpaper.ember': 'Brasa',
} satisfies SameKeys<typeof source>;
