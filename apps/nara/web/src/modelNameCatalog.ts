/**
 * Hands the catalog-dependent helpers of `@cindy/model-providers` to the Thin Shell's model name
 * cache. Import this module for its side effect from the UI bundle entry: the UI bundle owns the
 * model catalog, the Thin Shell must not bundle it (see `modelPickerPure.ts`).
 */
import {
  catalogModelIdCandidates,
  unifiedModelEntries,
  unifiedModelKeyId,
} from '@cindy/model-providers';
import { installModelNameCatalog } from './modelNameCache';

installModelNameCatalog({ catalogModelIdCandidates, unifiedModelEntries, unifiedModelKeyId });
