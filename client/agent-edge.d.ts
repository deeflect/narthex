export declare function routed(pathname: string): string[];
export declare function isProtectedPath(pathname: string): boolean;
export declare function isWellKnown(pathname: string): boolean;
export declare function noTransform(res: Response): boolean;
export declare function mediaWeights(value: string | null, targets: readonly string[]): Map<string, number>;
export declare function acceptsMarkdown(value: string | null): boolean;
export declare function limitedBytes(res: Request | Response, maxBytes?: number): Promise<Uint8Array<ArrayBuffer> | null>;
export declare function limitedText(res: Request | Response, maxBytes?: number): Promise<string | null>;
export interface RequestMeta {
    ua?: string | null;
    referer?: string | null;
    ifNoneMatch?: string | null;
    mdSuffix?: string;
    sigAgent?: string | null;
    verifiedBot?: string | null;
}
export interface AgentEdgeBinding {
    isProtected?(url: string): Promise<boolean> | boolean;
    /** Files to read the corpus from, best first. Empty when the answer to this URL is already cached. */
    corpusPaths?(url: string): Promise<readonly string[]> | readonly string[];
    wellKnown(url: string, meta?: RequestMeta): Promise<Response | null>;
    search(url: string, corpus: string | null, meta?: RequestMeta): Promise<Response>;
    ask?(url: string, method: string, accept: string | null, bodyText: string | null, corpus: string | null, meta?: RequestMeta): Promise<Response>;
    mcp?(url: string, method: string, bodyText: string | null, corpus: string | null, meta?: RequestMeta, pageHtml?: {
        url: string;
        html: string;
    } | null): Promise<Response>;
    wrap(url: string, accept: string | null, method: string, response: Response, meta?: RequestMeta): Promise<Response>;
    fallbackFor(url: string, accept: string | null): Promise<{
        canonical?: string;
        recover?: boolean;
        auto?: boolean;
    }>;
    notFound(url: string, corpus: string | null, meta?: RequestMeta): Promise<Response | null>;
    autoLlms(url: string, homeHtml: string, sitemapXml: string | null, meta?: RequestMeta): Promise<Response | null>;
}
interface SiteEnv {
    AGENT_EDGE?: AgentEdgeBinding;
    ASSETS?: {
        fetch(request: Request): Promise<Response>;
    };
}
type Handler = (request: Request) => Promise<Response>;
export declare function requestMeta(req: Request): {
    ua: string | null;
    referer: string | null;
    ifNoneMatch: string | null;
    sigAgent: string | null;
    verifiedBot: string | null;
};
export declare function privateResponse(req: Request, res: Response): Response;
export declare function recover404(request: Request, original: Response, edge: AgentEdgeBinding, next: Handler, corpus: () => Promise<string | null>, publicSource?: Handler): Promise<Response>;
export declare function headOnly(res: Response): Response;
export declare function withAgentEdge(request: Request, env: SiteEnv, next: Handler, opts?: {
    corpusPaths?: readonly string[];
}): Promise<Response>;
export {};
