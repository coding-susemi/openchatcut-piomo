import { bindingMode, boundProjectId, projectForRead, requestedProjectId, targetMcpProject } from './mcp-binding.ts';
import { mcpStatus, mcpTools } from './mcp-tool-catalog.ts';
import { createExternalProject, listExternalProjects } from './projects.ts';
import { sendMcpToolListChangedIfChanged } from './mcp-tool-exposure.ts';
import { ExternalEditorCallError } from './broker.ts';
import type { McpSession } from './mcp.ts';

function editorUrl(args: Record<string, unknown>, projectId: string, fallbackBase: string): string {
  const base = String(args.editorBaseUrl ?? '').trim() || fallbackBase;
  return `${base.replace(/\/+$/, '')}/#/editor/${encodeURIComponent(projectId)}`;
}

export async function callControlTool(
  session: McpSession,
  name: string,
  args: Record<string, unknown>,
  baseUrl: string,
): Promise<unknown | undefined> {
  if (name === 'openchatcut_status') return mcpStatus(session);
  if (name === 'list_projects') {
    const projects = await listExternalProjects(args.includeDeleted === true);
    return projects.map((project) => ({
      ...project,
      editorUrl: editorUrl(args, project.id, baseUrl),
    }));
  }
  if (name === 'create_project') {
    if (boundProjectId(session)) {
      throw new ExternalEditorCallError(
        'rejected',
        'A project-bound MCP session cannot create or switch to another project. Start a new MCP session.',
      );
    }
    const project = await createExternalProject(args);
    return { ...project, editorUrl: editorUrl(args, project.id, baseUrl) };
  }
  if (name === 'target_project') {
    const projectId = requestedProjectId(args.projectId);
    if (!projectId) throw new ExternalEditorCallError('rejected', 'projectId is required');
    const url = editorUrl(args, projectId, baseUrl);
    const binding = await targetMcpProject(session, projectId, url);
    await sendMcpToolListChangedIfChanged(session, mcpTools(session));
    return { ok: true, bindingMode: bindingMode(session), binding, editorUrl: url };
  }
  if (name === 'get_editor_url') {
    const projectId = projectForRead(session, args.projectId);
    return { projectId, editorUrl: editorUrl(args, projectId, baseUrl) };
  }
  return undefined;
}
