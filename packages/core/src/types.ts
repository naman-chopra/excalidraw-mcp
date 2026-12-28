// Shared Excalidraw scene types. `ExcalElement` is intentionally open: unknown
// properties from newer Excalidraw versions must survive round-trips untouched.

export type FillStyle = 'hachure' | 'cross-hatch' | 'solid' | 'zigzag';
export type StrokeStyle = 'solid' | 'dashed' | 'dotted';
export type TextAlign = 'left' | 'center' | 'right';
export type VerticalAlign = 'top' | 'middle' | 'bottom';
export type Arrowhead = string | null;
export type Roundness = { type: number; value?: number } | null;

export interface BoundRef {
  id: string;
  type: string;
}

export interface Binding {
  elementId: string;
  focus?: number;
  gap?: number;
  fixedPoint?: [number, number] | null;
  mode?: string;
  [key: string]: unknown;
}

export interface ExcalElement {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  angle?: number;
  strokeColor?: string;
  backgroundColor?: string;
  fillStyle?: string;
  strokeWidth?: number;
  strokeStyle?: string;
  roughness?: number;
  opacity?: number;
  groupIds?: string[];
  frameId?: string | null;
  roundness?: Roundness;
  seed?: number;
  version?: number;
  versionNonce?: number;
  isDeleted?: boolean;
  boundElements?: BoundRef[] | null;
  updated?: number;
  created?: number;
  link?: string | null;
  locked?: boolean;
  index?: string;
  customData?: Record<string, unknown>;
  // text
  text?: string;
  rawText?: string;
  originalText?: string;
  fontSize?: number;
  fontFamily?: number;
  textAlign?: TextAlign;
  verticalAlign?: VerticalAlign;
  containerId?: string | null;
  autoResize?: boolean;
  lineHeight?: number;
  // linear
  points?: [number, number][];
  lastCommittedPoint?: [number, number] | null;
  startBinding?: Binding | null;
  endBinding?: Binding | null;
  startArrowhead?: Arrowhead;
  endArrowhead?: Arrowhead;
  elbowed?: boolean;
  // frame
  name?: string | null;
  [key: string]: any;
}

export interface AppState {
  viewBackgroundColor?: string;
  theme?: string;
  gridSize?: number | null;
  gridModeEnabled?: boolean;
  currentItemFontFamily?: number;
  currentItemFontSize?: number;
  currentItemStrokeColor?: string;
  currentItemBackgroundColor?: string;
  currentItemFillStyle?: string;
  currentItemStrokeWidth?: number;
  currentItemRoughness?: number;
  currentItemStrokeStyle?: string;
  currentItemTextAlign?: string;
  currentItemEndArrowhead?: Arrowhead;
  currentItemStartArrowhead?: Arrowhead;
  [key: string]: unknown;
}

export interface ExcalScene {
  type: 'excalidraw';
  version: 2;
  source?: string;
  elements: ExcalElement[];
  appState: AppState;
  files: Record<string, any>;
  [key: string]: unknown;
}

export interface StyleProps {
  strokeColor?: string;
  backgroundColor?: string;
  fillStyle?: FillStyle | string;
  strokeWidth?: number;
  strokeStyle?: StrokeStyle | string;
  roughness?: number;
  opacity?: number;
  roundness?: Roundness;
  fontFamily?: number;
  fontSize?: number;
  textAlign?: TextAlign;
  verticalAlign?: VerticalAlign;
  startArrowhead?: Arrowhead;
  endArrowhead?: Arrowhead;
  angle?: number;
}

export type NodeShape = 'box' | 'round' | 'ellipse' | 'diamond' | 'triangle' | 'text' | 'frame' | 'panel';
export type EdgeKind = 'arrow' | 'line' | 'dashed' | 'dotted' | 'bi' | 'elbow' | 'curved';
export type Target = 'browser' | 'obsidian' | 'both';

export interface NodeSpec {
  id?: string;
  label: string;
  shape?: NodeShape | string;
  tone?: string;
  group?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  style?: StyleProps;
}

export interface EdgeSpec {
  id?: string;
  from: string;
  to: string;
  label?: string;
  kind?: EdgeKind | string;
  tone?: string;
  style?: StyleProps;
  startAnchor?: 'auto' | 'left' | 'right' | 'top' | 'bottom' | 'center' | string;
  endAnchor?: 'auto' | 'left' | 'right' | 'top' | 'bottom' | 'center' | string;
  route?: 'straight' | 'curved' | 'elbow' | string;
  waypoints?: Array<[number, number] | { x: number; y: number }>;
}

export interface DiagramInput {
  target?: Target;
  workspace?: string;
  doc?: string;
  preset?: string;
  layout?: 'LR' | 'TB' | 'auto';
  mode?: 'replace' | 'append' | 'create';
  title?: string;
  nodes?: NodeSpec[];
  edges?: EdgeSpec[];
}

export type PatchOp =
  | ({ op: 'add' } & NodeSpec & { opId?: string })
  | {
      op: 'update';
      id: string;
      label?: string;
      tone?: string;
      shape?: string;
      group?: string;
      style?: StyleProps;
      w?: number;
      h?: number;
      x?: number;
      y?: number;
      locked?: boolean;
      customData?: Record<string, unknown> | null;
      frameId?: string | null;
      containerId?: string | null;
      startBinding?: unknown;
      endBinding?: unknown;
      elbowed?: boolean;
      props?: Record<string, unknown>;
      points?: Array<[number, number] | { x: number; y: number }>;
      route?: string;
      startAnchor?: string;
      endAnchor?: string;
      waypoints?: Array<[number, number] | { x: number; y: number }>;
    }
  | ({
      op: 'connect';
      id?: string;
      from: string;
      to: string;
      opId?: string;
    } & Omit<EdgeSpec, 'id' | 'from' | 'to'>)
  | { op: 'remove'; id?: string; ids?: string[] }
  | { op: 'move'; id: string; x: number; y: number }
  | { op: 'restyle'; id?: string; ids?: string[] | 'all'; tone?: string; style?: StyleProps }
  | ({ op: 'raw' } & Record<string, any>)
  | ({ op: 'align' } & Record<string, any>)
  | ({ op: 'distribute' } & Record<string, any>)
  | ({ op: 'restack' } & Record<string, any>)
  | ({ op: 'duplicate' } & Record<string, any>)
  | ({ op: 'group' } & Record<string, any>)
  | ({ op: 'ungroup' } & Record<string, any>)
  | ({ op: 'lock' | 'unlock' } & Record<string, any>)
  | ({ op: 'clear' } & Record<string, any>)
  | ({ op: 'snapshot' | 'import' } & Record<string, any>);

export interface PatchInput {
  target?: Target;
  workspace?: string;
  doc?: string;
  preset?: string;
  ops: PatchOp[];
}

export interface PatchResult {
  applied: number;
  warnings: string[];
  removed?: string[];
  changed: boolean;
}

export class ToolError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.status = status;
  }
}
