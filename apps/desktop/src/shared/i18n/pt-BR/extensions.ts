import type { extensions as source } from '../en-US/extensions';
import type { SameKeys } from '../message';

export const extensions = {
  'extensions.title': 'Extensões',
  'extensions.loadUnpacked': 'Carregar sem pacote…',
  'extensions.loadUnpacked.dialogTitle': 'Carregar extensão sem pacote',
  'extensions.store.heading': 'Instalar da Chrome Web Store',
  'extensions.store.note': 'Cole o endereço da página da loja ou o ID da extensão. Extensões que dependem de APIs de navegador que o Bonnie não oferece podem não funcionar.',
  'extensions.install': 'Instalar',
  'extensions.installing': 'Instalando…',
  'extensions.installed': '{name} foi instalada.',
  'extensions.empty': 'Nenhuma extensão instalada.',
  'extensions.remove': 'Remover',

  'extensions.error.input': 'Informe um endereço da Chrome Web Store ou um ID de extensão de 32 letras.',
  'extensions.error.tooLarge': 'O pacote da extensão é grande demais. A extensão não foi instalada.',
  'extensions.error.emptyResponse': 'A loja devolveu uma resposta vazia para esta extensão.',
  'extensions.error.storeStatus': 'A loja respondeu {status} para esta extensão.',
  'extensions.error.idMismatch': 'O pacote não pertence à extensão pedida. A extensão não foi instalada.',
  'extensions.error.publisher': 'O pacote não está assinado pela Chrome Web Store. A extensão não foi instalada.',
  'extensions.error.signature': 'A assinatura do pacote não é válida. A extensão não foi instalada.',
  'extensions.error.contents': 'O conteúdo do pacote não é válido. A extensão não foi instalada.',
  'extensions.error.noManifest': 'A pasta não contém um arquivo manifest.json.',
} satisfies SameKeys<typeof source>;
