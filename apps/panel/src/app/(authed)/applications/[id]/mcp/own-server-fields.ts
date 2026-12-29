export interface OwnMcpServer {
  uri: string;
  name: string;
  description?: string;
  scopes?: Array<{ name: string; description: string }>;
}

/**
 * The permissions typed one per line, the scope first and what it allows
 * after it. A line with no explanation keeps an empty one, which the API
 * refuses by name rather than this dropping the line.
 *
 * @example
 * permissionsFromLines('notes:read  Read your notes'); // [{ name: 'notes:read', description: 'Read your notes' }]
 */
export function permissionsFromLines(text: string): Array<{ name: string; description: string }> {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [name = ''] = line.split(/\s/, 1);
      return { name, description: line.slice(name.length).trim() };
    });
}
