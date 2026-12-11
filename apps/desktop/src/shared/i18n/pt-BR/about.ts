import type { about as source } from '../en-US/about';
import type { SameKeys } from '../message';

export const about = {
  'about.title': 'Sobre o Bonnie',
  'about.tagline': 'Um navegador de desktop para as pessoas e para os agentes delas.',
  'about.version': 'Versão',
  'about.runtime': 'Ambiente de execução',
  'about.platform': 'Plataforma',
  'about.license': 'Licenciado sob a Apache License 2.0.',
} satisfies SameKeys<typeof source>;
