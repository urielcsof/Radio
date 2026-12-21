export interface RadioStation {
  stationuuid: string;
  name: string;
  url_resolved: string;
  homepage?: string;
  favicon?: string;
  tags: string;
  country: string;
  countrycode: string;
  language: string;
  codec: string;
  bitrate: number;
  votes: number;
  clickcount: number;
  hls: 0 | 1;
  isHttps: boolean;
  savedAt?: number;
}

export type PlaybackStatus =
  | 'idle'
  | 'loading'
  | 'retrying'
  | 'playing'
  | 'paused'
  | 'error';

export type ErrorKind = '' | 'network' | 'unsupported' | 'https_blocked';
export type SpectrumMode = 'real' | 'organic';
export type VisualizerStyle = 'bars' | 'curve';
export type PopupTab = 'discover' | 'mexico' | 'favorites' | 'recents';

export interface PlaybackState {
  status: PlaybackStatus;
  station: RadioStation | null;
  volume: number;
  muted: boolean;
  retryAttempt: number;
  maxRetries: number;
  errorKind: ErrorKind;
  errorMessage: string;
  spectrumMode: SpectrumMode;
}

export interface FilterFacets {
  countries: Array<{ code: string; name: string; count: number }>;
  tags: Array<{ name: string; count: number }>;
  languages: Array<{ name: string; count: number }>;
}

export interface ExtensionFileEntry {
  path: string;
  label: string;
  role: string;
  kind: 'code' | 'image';
  language?: string;
}
