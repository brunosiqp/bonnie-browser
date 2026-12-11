import type { diagnostics as source } from '../en-US/diagnostics';
import type { SameKeys } from '../message';

export const diagnostics = {
  'diagnostics.title': 'Diagnóstico',
  'diagnostics.openLogs': 'Abrir a pasta de logs',
  'diagnostics.memory': 'Memória',
  'diagnostics.processes': 'Processos',
  'diagnostics.tabs': 'Abas',
  'diagnostics.agentSessions': 'Sessões de agente',
  'diagnostics.uptime': 'Tempo em execução',
  'diagnostics.column.type': 'Tipo',
  'diagnostics.column.name': 'Nome',
  'diagnostics.column.memory': 'Memória',
  'diagnostics.column.cpu': 'CPU',
  'diagnostics.platform': 'Plataforma de agentes',
  'diagnostics.platform.listening': 'Escutando em {url} (somente nesta máquina).',
  'diagnostics.platform.stopped': 'Parada.',
  'diagnostics.log': 'Log recente',
  'diagnostics.log.empty': 'Nenhum registro.',
} satisfies SameKeys<typeof source>;
