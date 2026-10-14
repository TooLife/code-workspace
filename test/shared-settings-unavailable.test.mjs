import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {register} from 'node:module';
import {setDevice} from '../apps/web/src/api.ts';
// Browser styles have no effect on the server-rendered state assertions.
register('data:text/javascript,'+encodeURIComponent("export async function load(url,context,next){if(url.endsWith('.css'))return {format:'module',source:'export {}',shortCircuit:true};return next(url,context);}"),import.meta.url);
const {SharedSettings}=await import('../apps/web/src/SharedMode.tsx');
const {AiSettingsPanel,NotificationSettingsPanel}=await import('../apps/web/src/App.tsx');

function render(devices,selected='',directory=''){
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  if(devices!==undefined)client.setQueryData(['devices'],devices);
  client.setQueryData(['private-settings',selected],{parentFolder:directory,tools:{}});
  client.setQueryData(['client-capabilities',selected],{agents:[],tools:[]});
  client.setQueryData(['ai-settings'],{baseUrl:'',model:'',hasApiKey:false});
  client.setQueryData(['notifications'],{review:{platform:'wecom',configured:false},plan:{platform:'wecom',configured:false}});
  setDevice(selected);
  try{return renderToStaticMarkup(React.createElement(QueryClientProvider,{client},React.createElement(SharedSettings,null,React.createElement(AiSettingsPanel),React.createElement(NotificationSettingsPanel))));}
  finally{client.clear();setDevice('');}
}
test('account without a device shows all settings cards and the access limitation instead of endless connection',()=>{
  const html=render([]);
  for(const heading of ['本地目录','本机 Agent','模型 API','通知配置'])assert(html.includes(heading));
  assert(html.includes('当前浏览器无法检测本机工具'));
  assert(!html.includes('正在连接本机'));assert(!html.includes('正在读取设备状态'));
  assert(!html.includes('private-settings-children'));
  assert(html.includes('name="parentFolder"'));assert(html.includes('目录保存在当前设备上'));
  assert(!html.includes('C:\\Users\\Windows User\\Workspaces'));
  assert(html.includes('保存目录'));
  const selectButton=html.match(/<button[^>]*>选择目录<\/button>/)?.[0];
  assert(selectButton);assert(!selectButton.includes('disabled'));
  assert(!html.includes('webkitdirectory'));
});
test('Mac, Windows, offline and missing devices share the same fields and actions',()=>{
  const pages=[render([]),render(undefined),render([{id:'offline',platform:'win32',online:false}],'offline'),render([{id:'online',platform:'darwin',online:true}],'online','/Mac/workspaces'),render([{id:'online',platform:'win32',online:true}],'online','C:\\Users\\Windows User\\Workspaces')];
  const inventory=html=>[...html.matchAll(/<(input|button|select)\b/g)].map(match=>match[1]);
  for(const page of pages){assert.deepEqual(inventory(page),inventory(pages[0]));assert(!page.includes('private-settings-children'));}
  assert(pages[0].includes('name="parentFolder"'));
  assert(pages[4].includes('value="C:\\Users\\Windows User\\Workspaces"'));
  assert(!pages[0].includes('C:\\Users\\Windows User\\Workspaces'));
  assert(pages[0].includes('aria-label="Base URL"'));
  assert(pages[0].includes('aria-label="API '+String.fromCharCode(23494,38053)+'"'));
});
