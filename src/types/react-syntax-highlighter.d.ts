// Ambient types for react-syntax-highlighter (the package ships none).
declare module "react-syntax-highlighter" {
  import type { ComponentType, CSSProperties } from "react";
  export interface SyntaxHighlighterProps {
    language?: string;
    style?: Record<string, CSSProperties>;
    customStyle?: CSSProperties;
    showLineNumbers?: boolean;
    wrapLongLines?: boolean;
    children: string;
    className?: string;
    codeTagProps?: { style?: CSSProperties };
  }
  export const Prism: ComponentType<SyntaxHighlighterProps>;
  export const Light: ComponentType<SyntaxHighlighterProps>;
  export default ComponentType<SyntaxHighlighterProps>;
}

declare module "react-syntax-highlighter/dist/esm/styles/prism" {
  export const oneDark: Record<string, import("react").CSSProperties>;
  export const oneLight: Record<string, import("react").CSSProperties>;
  export const vscDarkPlus: Record<string, import("react").CSSProperties>;
}
