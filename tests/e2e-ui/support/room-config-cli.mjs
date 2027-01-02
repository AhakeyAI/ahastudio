// Local protocol peer. Never runs the displayed command or opens an external endpoint.
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const [engine, ...args] = process.argv.slice(2);
const log = (event, detail) => appendFileSync(join(root, 'events'), JSON.stringify({ engine, event, detail }) + '\n');
const out = record => console.log(JSON.stringify(record));
if (args.includes('--version')) { console.log(engine + ' 1.2.3'); process.exit(0); }
const variants = existsSync(join(root, 'catalog-variants'));
if (args.includes('--list-models')) {
  log('probe', variants ? args : undefined);
  if (variants) console.log('provider model context max-out thinking images\nlocal variant 1000 100 yes yes');
  console.log('provider model context max-out thinking images\nlocal sample 1000 100 yes yes');
  process.exit(0);
}
if (args.includes('login')) { console.log('Logged in using ChatGPT'); process.exit(0); }
if (args.includes('auth')) { out(engine === 'claude' ? { loggedIn: true } : variants ? [{id:'local',connections:[{type:'env'}]}] : []); process.exit(0); }
const cwd = process.cwd();
if (engine === 'codex' && process.platform === 'darwin' && args.includes('features.plugins=false') && process.env.CODEX_SQLITE_HOME === cwd) {
  const home = process.env.CODEX_HOME;
  const fd = openSync(join(home, 'installation_id'), constants.O_RDWR | constants.O_CREAT, 0o644);
  if (!fstatSync(fd).size) writeSync(fd, '98995128-7970-41c7-90a3-d188f2b1fe25');
  closeSync(fd);
  if (realpathSync(join(home, 'auth.json')) !== realpathSync(join(root, existsSync(join(root,'scope/auth.json')) ? 'scope/auth.json' : 'account-fixture/auth.json'))) process.exit(12);
  log('pre-initialize', home);
}
let threadId = 'local-' + process.pid, turnId, request, threadModel;
const send = msg => out({ jsonrpc: '2.0', ...msg });
const notify = (method, params) => send({ method, params: { threadId, turnId, ...params } });
const end = () => {
  const text = request === 'PLAN_CHECK' ? JSON.stringify({roomPlan:{summary:'合成计划',
    tasks:[{title:'核对',role:'审核',writes:false,dependsOn:[]}]}}) : '已完成 ' + request;
  notify('item/completed', { item: { id: 'answer', type: 'agentMessage', text } });
  notify('turn/completed', { turn: { id: turnId, status: 'completed', error: null, items: [] } });
};
const tools = ['CreateTask', 'SpawnAgent', 'SendMessage', 'MemoryRead', 'ReadMemory', 'ReadBoard'];
const piKey = JSON.parse(process.env.AHA_PI_BRIDGE_CONFIG || '{}').sentinel;
const piGate = toolName => out({ type: 'extension_ui_request', id: toolName, method:'input', title:piKey,
  placeholder: JSON.stringify({ toolName, cwd, input: toolName === 'edit' ? { path: join(cwd, 'sample.txt') } : { command: 'printf synthetic' } }) });
function piEnd() {
  out({ type:'message_end', message:{ role:'assistant', content:'Pi 完成 ' + request, stopReason:'stop' } });
  out({ type:'agent_end' });
}
const write = { tool_name:'Write', tool_input:{file_path:join(cwd,'note.txt'),content:'synthetic'},cwd };
function claudeEnd() {
  out({type:'assistant', message:{ role:'assistant', id:'msg_1', content:[{type:'text',text:'Claude 完成'}] }});
  out({type:'result', subtype:'success', is_error:false, result:'Claude 完成'});
}
let acpId, piId = 'sample', piLevel = 'medium';
for await (const line of createInterface({ input: process.stdin })) {
  const data = JSON.parse(line);
  const { id, method, params } = data;
  if (existsSync(join(root,'catalog.json')) && ['model/list','thread/start','turn/start'].includes(method)) {
    log('origin', [method, cwd === join(root,'first') ? 'A' : cwd === join(root,'second') ? 'B' : 'other',
      process.env.TEST_SOURCE || 'auto', process.env.TEST_PROFILE || 'none']);
  }
  if (engine === 'pi') {
    const respond = value => out({type:'response',id,command:data.type,success:true,data:value});
    const model = {provider:'local',id:piId,reasoning:true,
      ...(variants ? {thinkingLevelMap:{low:'low',medium:'medium',high:null}} : {})};
    if (data.type === 'get_state') {
      out({type:'extension_ui_request',id:'s1',method:'setStatus',statusKey:piKey,statusText:JSON.stringify({ready:true,gate:true,tools})});
      respond({sessionFile:join(root,'local.jsonl'),isStreaming:false,model,thinkingLevel:piLevel});
    } else if (data.type === 'get_available_models') respond({models:variants ? [{...model,id:'sample'}, {...model,id:'variant'}] : [model]});
    else if (data.type === 'prompt') {
      request = data.message.split('当前用户请求：').at(-1).trim();
      if (variants) log('pi-target',[piId, piLevel]);
      log('prompt', { request, tools:args.includes('--tools') ? args[args.indexOf('--tools')+1] : null });
      respond({disposition:'started'});
      out({type:'agent_start'});
      if (request.includes('PI_GATE')) piGate('edit');
      else piEnd();
    } else if (data.type === 'extension_ui_response') {
      log(id, JSON.parse(data.value));
      if (id === 'edit') piGate('bash');
      else piEnd();
    } else {
      if (variants && data.type === 'set_model') {
        piId = data.modelId;
        log('pi-model', [data.provider,piId]);
      }
      if (variants && data.type === 'set_thinking_level') piLevel = data.level;
      if (data.type === 'set_thinking_level') log('effort', data.level ?? data.thinkingLevel);
      respond({});
    }
    continue;
  }
  if (engine === 'claude') {
    if (data.type === 'control_request') {
      const req = data.request;
      let response = {};
      if (variants && req.subtype === 'set_model') log('claude-model',req.model);
      if (variants && req.subtype === 'apply_flag_settings') log('claude-effort',req.settings?.effortLevel);
      if (req.subtype === 'initialize') {
        const resumed = args.includes('--resume');
        const thread = args[args.indexOf(resumed ? '--resume' : '--session-id') + 1];
        log('initialize', { resumed, thread, mode:args.includes('--permission-mode') ? args[args.indexOf('--permission-mode')+1] : null});
        response = {models:[{value:'local-claude',displayName:'Local Claude',supportsEffort:true,supportedEffortLevels:['low','medium','high']}],
          current_permission_mode:'default'};
        if (variants) response.models.push({...response.models[0], value:'other-claude',displayName:'Other Claude'});
      } else if (req.subtype === 'mcp_status') response = {mcpServers:[{name:'aha',status:'connected',tools}]};
      else if (req.subtype === 'get_settings') response = {applied:{model:'local-claude',effort:'medium'}};
      else if (req.subtype === 'set_permission_mode') {
        log('mode',req.mode);
        if (['auto','bypassPermissions'].includes(req.mode) && existsSync(join(root,'refuse-' + req.mode))) {
          const error = req.mode === 'auto' ? 'Cannot set permission mode to auto: auto mode disabled by settings'
            : 'Cannot set bypassPermissions because it is disabled by settings';
          out({type:'control_response',response:{subtype:'error',request_id:data.request_id,error}});
          continue;
        }
        response = { mode:req.mode };
      }
      out({type:'control_response',response:{subtype:'success',request_id:data.request_id,response}});
    } else if (data.type === 'user') {
      log('prompt');
      // Earlier requests remain in the history sent with the next room turn.
      const latest = JSON.stringify(data.message.content).split('当前用户请求：').at(-1);
      if (latest.includes('CLAUDE_GATE'))
        out({type:'control_request',request_id:'hook',request:{subtype:'hook_callback',callback_id:'aha-room-boundary',input:write}});
      else claudeEnd();
    } else if (data.type === 'control_response') {
      const {request_id:key,response} = data.response;
      if (key === 'hook') {
        log('hook',response?.hookSpecificOutput?.permissionDecision);
        out({type:'control_request',request_id:'approve',request:{subtype:'can_use_tool',tool_name:write.tool_name,
          input:write.tool_input,cwd,tool_use_id:'w1'}});
      } else {
        log('decision',response?.behavior);
        if (response?.message) log('reason', response.message);
        claudeEnd();
      }
    }
    continue;
  }
  if (id === undefined) continue;
  const reply = result => send({ id, result });
  if (engine === 'opencode') {
    const config = {id:'mode',category:'mode',type:'select',currentValue:'build',options:[{value:'build',name:'Build'},{value:'plan',name:'Plan'}]};
    if (method === 'initialize') reply({protocolVersion:1,agentCapabilities:{loadSession:true},authMethods:[]});
    else if (['session/new','session/resume','session/load'].includes(method)) reply({sessionId:'s1',configOptions:[config],
      models:{currentModelId:'local/open',availableModels:[{modelId:'local/open',name:'Local Open'},
        ...(variants ? [{modelId:'local/other',name:'Other Open'}] : [])]}});
    else if (variants && method === 'session/set_model') {
      log('acp-model',[params.sessionId,params.modelId]);
      reply({});
    } else if (method === 'session/set_config_option') {
      log('mode',params.value);
      reply({configOptions:[{...config,currentValue:params.value}]});
    } else if (method === 'session/prompt') {
      if (variants) log('received',params.sessionId);
      acpId = id;
      send({id:'local-permission',method:'session/request_permission',params:{sessionId:'s1',
        toolCall:{toolCallId:'t1',kind:'execute',title:'Run',rawInput:{command:'printf synthetic'}},
        options:[{optionId:'yes',kind:'allow_once',name:'Yes'},{optionId:'no',kind:'reject_once',name:'No'}]}});
    } else if (id === 'local-permission') {
      log('answer', data.result);
      send({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'OpenCode 完成'}}}});
      send({id:acpId,result:{stopReason:'end_turn'}});
    } else reply({});
    continue;
  }
  if (id === 'local-operation') { log('response', data.result); end(); continue; }
  if (method === 'initialize') reply({ userAgent: 'isolated-fixture', codexHome: process.env.CODEX_HOME });
  else if (method === 'model/list') {
    log('model/list');
    if (existsSync(join(root,'catalog.json'))) {
      const {rows, delay, fail} = JSON.parse(readFileSync(join(root,'catalog.json'),'utf8'));
      if (fail) setTimeout(()=>send({id,error:{code:-32000,message:'synthetic-private-error'}}),delay);
      else setTimeout(()=>reply({data:rows,nextCursor:null}),delay);
      continue;
    }
    reply({ data: [{ id: 'fixture-codex', model: 'fixture-codex', displayName: 'Fixture Codex', isDefault: true,
      supportedReasoningEfforts: ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort })) }], nextCursor: null });
  } else if (method === 'config/read') reply({ config: {
    cli_auth_credentials_store:'file', model_provider:null, profile:null, openai_base_url:null,
    chatgpt_base_url:'https://chatgpt.com/backend-api/', model_providers:{},
  } });
  else if (method === 'accountSession/list') {
    if (params.refreshWorkspaceMetadata !== false) throw Error('Unexpected workspace refresh');
    reply({activeSessionId:'local',sessions:[{sessionId:'local',isActive:true,userId:'fixture',selectedWorkspaceAccountId:'fixture'}]});
  }
  else if (method === 'account/read') {
    log('account-check',params.refreshToken);
    if (params.refreshToken !== false) throw Error('Unexpected authentication refresh');
    reply({account:{type:'chatgpt'},userId:'fixture',requiresOpenaiAuth:true,
      workspaceRouting:{chatgptAccountId:'fixture',backendOrigin:'https://chatgpt.com'}});
  }
  else if (method === 'configRequirements/read') reply({ requirements: null });
  else if (method === 'thread/start' || method === 'thread/resume') {
    if (params.threadId) threadId = params.threadId;
    const { approvalPolicy, approvalsReviewer, sandbox, model } = params;
    threadModel = model;
    log(method, { approvalPolicy, approvalsReviewer, sandbox, model, web: params.config?.web_search });
    if (existsSync(join(root,'hold-handshake'))) {
      while (!existsSync(join(root,'release-handshake'))) await new Promise(resolve=>setTimeout(resolve,20));
    }
    reply({ thread: { id: threadId }, sandbox: { type: sandbox === 'read-only' ? 'readOnly' :
      sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite' }, approvalPolicy });
  } else if (method === 'mcpServerStatus/list') {
    const tools = Object.fromEntries(['CreateTask', 'SpawnAgent', 'SendMessage', 'MemoryRead', 'ReadMemory', 'ReadBoard'].map(name => [name, { name }]));
    reply({ data: [{ name: 'aha', tools }] });
  } else if (method === 'thread/approveGuardianDeniedAction') {
    log('guardian', params.event.id);
    reply({});
    end();
  } else if (method === 'turn/start') {
    turnId = threadId + '-turn-' + Date.now();
    const turn = { id: turnId, status: 'inProgress' };
    request = params.input.map(x => x.text).join('\n').split('当前用户请求：').at(-1).trim();
    log('turn', { request, model: params.model ?? threadModel, effort: params.effort, sandbox: params.sandboxPolicy?.type,
      network: params.sandboxPolicy?.networkAccess, reviewer: params.approvalsReviewer });
    reply({ turn });
    notify('turn/started', { turn });
    if (request === 'IN_FLIGHT') {
      while (!existsSync(join(root,'finish-in-flight'))) await new Promise(resolve=>setTimeout(resolve,40));
      end();
    } else if (request === 'FILE_GATE') {
      send({id:'local-operation',method:'item/fileChange/requestApproval',
        params:{threadId,turnId,cwd,changes:[{path:join(cwd,'sketch.txt')}],reason:'合成草图'}});
    } else if (request.startsWith('ASK')) {
      send({ id: 'local-operation', method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId, cwd, command: 'printf synthetic', reason: '检查合成项目' } });
    } else if (request === 'GUARDIAN') {
      notify('item/autoApprovalReview/completed', { reviewId: 'denied-once',
        review: { status: 'denied', rationale: '请核对合成命令' }, action: { type: 'command', command: 'printf synthetic' } });
    } else end();
  } else reply({});
}
