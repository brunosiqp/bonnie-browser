import type { errors as source } from '../en-US/errors';
import type { SameKeys } from '../message';

export const errors = {
  'errors.load.tabTitle': 'Falha ao carregar a página',
  'errors.load.heading': 'O Bonnie não conseguiu abrir a página',
  'errors.load.site': 'Não foi possível carregar {host} ({error}).',
  'errors.load.page': 'Não foi possível carregar a página ({error}).',
  'errors.load.retry': 'Tentar de novo',

  'errors.insecure.heading': 'Esta conexão não é segura',
  'errors.insecure.lead': '{host} não oferece HTTPS. O que você enviar pode ser lido ou alterado por outras pessoas na rede.',
  'errors.insecure.back': 'Voltar',
  'errors.insecure.continue': 'Continuar para o site',

  'errors.platformNotRunning': 'A plataforma de agentes não está em execução',
} satisfies SameKeys<typeof source>;
