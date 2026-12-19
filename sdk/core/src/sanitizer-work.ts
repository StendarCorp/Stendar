export type SanitizerWorkKind =
  | 'detectorStages'
  | 'detectorInputUnits'
  | 'modeledDetectorUnits'
  | 'candidateChecks'
  | 'recoveryCalls'
  | 'discoveredSpans'
  | 'structureInputUnits'
  | 'structuralRowReads'
  | 'modeledOrderVisits'
  | 'mergeCalls'
  | 'mergeVisits'
  | 'projectionVisits'
  | 'renderCalls'
  | 'renderSpanVisits'
  | 'renderedUnits'
  | 'coordinateSlots'
  | 'selectedArraySlots';

export type SanitizerWork = (kind: SanitizerWorkKind, amount: number) => void;
