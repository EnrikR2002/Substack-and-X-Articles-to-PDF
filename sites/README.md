# Article to PDF & Word — ChatGPT Sites port
Source: EnrikR2002/Substack-and-X-Articles-to-PDF, upstream c18d5772da084ce37bb6a1302d67d909af62d39d.
The hosted Worker extracts public Substack and X content and only fetches from approved source/media hosts. The browser adapts the original PDFKit layout and applies Unicode fonts per document; it makes PDF files locally using a browser image decoder rather than native sharp.
## Source of truth

The live ChatGPT Site is the primary version. The public GitHub mirror lives in `sites/`; the original Next.js desktop app remains at the repository root. After a successful Site deployment, mirror the hosted source here. Check GitHub-only feature changes before mirroring, test compatible features in the Site, and do not blindly overwrite either side.

The public mirror excludes the private Site hosting manifest. Supply your own `.openai/hosting.json` with an authorized Sites project ID to build a deployable Worker. Never commit credentials, environment files, private deployment metadata, node_modules or dist.

`npm ci && npm run build && npm test`

Choose PDF for reading or Word (.docx) for editing. Both also work with locally pasted text; Word uses editable paragraphs, headings, lists and tables.
- For Substack, use the publication's substack.com post or supported share URL, not a custom domain. Paywalled content is limited to any public preview.
- An X article shared through an X status link is more reliable than a bare /i/article/ URL. If that direct link cannot be resolved by the public sources, the app asks for the sharing-post URL.
- Images from unsupported or blocked hosts remain text placeholders. The desktop app is unchanged.
