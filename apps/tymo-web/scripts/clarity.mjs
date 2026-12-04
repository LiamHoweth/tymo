/**
 * Microsoft Clarity session recording for the public marketing pages.
 *
 * Off unless CLARITY_PROJECT_ID is set, so local development and tests are
 * never recorded. Clarity masks everything typed into form fields in every
 * masking mode; admin pages are served elsewhere and never get the tag.
 */

const projectIdPattern = /^[a-z0-9]{4,32}$/i;

/** Returns the project id from the environment, or null when unset or malformed. */
export function clarityProjectId(env = process.env) {
  const id = env.CLARITY_PROJECT_ID?.trim();
  if (!id) return null;
  if (!projectIdPattern.test(id)) {
    console.warn("[clarity] CLARITY_PROJECT_ID is not a valid Clarity project id; recording is off.");
    return null;
  }
  return id;
}

/** Clarity's standard tracking code for one project. */
export function clarityTag(projectId) {
  return '<script>(function(c,l,a,r,i,t,y){c[a]=c[a]||function(){(c[a].q=c[a].q||[]).push(arguments)};'
    + 't=l.createElement(r);t.async=1;t.src="https://www.clarity.ms/tag/"+i;'
    + 'y=l.getElementsByTagName(r)[0];y.parentNode.insertBefore(t,y);'
    + `})(window,document,"clarity","script","${projectId}");</script>`;
}

/** Adds the tracking code just before </head>. Pages without a project id or a head come back unchanged. */
export function addClarity(body, projectId) {
  if (!projectId) return body;
  const html = body.toString("utf8");
  const headEnd = html.indexOf("</head>");
  if (headEnd === -1) return body;
  return Buffer.from(html.slice(0, headEnd) + clarityTag(projectId) + html.slice(headEnd));
}
