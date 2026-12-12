import 'react';

declare module 'react' {
  interface ModelViewerJSXAttributes
    extends DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> {
    src?: string;
    poster?: string;
    alt?: string;
    autoplay?: boolean | '';
    'camera-controls'?: boolean | '';
    'auto-rotate'?: boolean | '';
    'auto-rotate-delay'?: string | number;
    'interaction-prompt'?: 'auto' | 'when-focused' | 'none';
    'shadow-intensity'?: string | number;
    exposure?: string | number;
    'environment-image'?: string;
    'disable-tap'?: boolean | '';
    loading?: 'auto' | 'lazy' | 'eager';
    reveal?: 'auto' | 'interaction' | 'manual';
    ar?: boolean | '';
  }
  namespace JSX {
    interface IntrinsicElements {
      'model-viewer': ModelViewerJSXAttributes;
    }
  }
}

export {};
