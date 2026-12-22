/**
 * Identity of the Apptics Swift package in a project file. Xcode stores the URL exactly as the
 * developer pasted it, so the same package can appear as `https://github.com/zoho/Apptics-SP`,
 * `…/Apptics-SP.git`, with a trailing slash, in another case or as an SSH URL. Every lookup must
 * treat those as one package, or detection, removal and "already added" checks disagree and a
 * second reference to the same package gets added.
 */

/** URL written for a new Apptics package reference. */
export const APPTICS_SPM_REPOSITORY_URL = 'https://github.com/zoho/Apptics-SP';

/** A repository URL (pbxproj quotes allowed) reduced to a comparable identity. */
export function packageUrlIdentity(value: unknown): string {
  let url = String(value ?? '').trim();
  if (url.length >= 2 && url.startsWith('"') && url.endsWith('"')) url = url.slice(1, -1);
  url = url
    .toLowerCase()
    .replace(/^git@([^:/]+):/, 'https://$1/')
    .replace(/^(?:ssh|git|http):\/\/(?:git@)?/, 'https://')
    .replace(/^https:\/\/www\./, 'https://');
  // Trailing slashes trimmed with a loop: /\/+$/ backtracks quadratically on a long run of slashes.
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end--;
  return url.slice(0, end).replace(/\.git$/, '');
}

/** True when `value` names the Apptics Swift package, in any of the forms Xcode may have stored. */
export function isAppticsPackageUrl(value: unknown): boolean {
  return packageUrlIdentity(value) === packageUrlIdentity(APPTICS_SPM_REPOSITORY_URL);
}

/** Ruby defining `apptics_package_url?(url)`, the same test for xcodeproj scripts. */
export const RUBY_IS_APPTICS_PACKAGE_URL = `
    def apptics_package_url?(url)
      u = url.to_s.strip.downcase
      u = u.sub(/\\Agit@([^:\\/]+):/) { "https://#{$1}/" }
      u = u.sub(%r{\\A(?:ssh|git|http)://(?:git@)?}, 'https://').sub(%r{\\Ahttps://www\\.}, 'https://')
      u = u.sub(%r{/+\\z}, '').sub(/\\.git\\z/, '')
      u == 'https://github.com/zoho/apptics-sp'
    end
`;
