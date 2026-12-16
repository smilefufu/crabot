// This private path can bind only the fixed MXC created by the original launcher.
// The owner retains the original MXC handle for all subsequent exit and tree checks.
static bool WindowsSuffix(const std::wstring& path, const wchar_t* suffix) {
  const auto size = wcslen(suffix);
  return path.size() > size && CompareStringOrdinal(path.c_str() + path.size() - size, -1, suffix, -1, TRUE) == CSTR_EQUAL;
}
static napi_value PrepareMxc(napi_env env, napi_value* args) {
  auto work = Original<Work>(env, args[0], workTag);
  const auto launcher = FullLocalPath(env, args[1]), image = FullLocalPath(env, args[4]);
  if (!WindowsSuffix(launcher,L"\\bin\\crabot.exe") || !WindowsSuffix(image,L"\\crabot-native\\vendor\\mxc\\1.1.0\\win32-x64\\wxc-exec.exe"))
    throw std::runtime_error("Expected the original installed Windows launcher and MXC");
  uint32_t length = 0;
  if (napi_get_array_length(env,args[2],&length)!=napi_ok || length!=3) throw std::runtime_error("Expected the three original Windows work pipes");
  napi_value argv, materials; napi_create_array_with_length(env,4,&argv); napi_create_array_with_length(env,2,&materials);
  napi_set_element(env,argv,0,String(env,"_execution-user-mxc-stdio"));
  std::set<std::string> names;
  for (uint32_t i=0;i<3;++i) {
    napi_value arg; napi_get_element(env,args[2],i,&arg); const auto id=Text(env,arg);
    if (id.size()!=64 || id.find_first_not_of("0123456789abcdef")!=std::string::npos || !names.insert(id).second)
      throw std::runtime_error("Invalid original Windows work pipe identity");
    napi_set_element(env,argv,i+1,arg);
  }
  const auto policy=Text(env,args[3])+"\\policy.json";
  napi_set_element(env,materials,0,String(env,policy)); napi_set_element(env,materials,1,args[4]);
  napi_value base[]={args[0],args[1],argv,args[3],materials};
  auto result=PrepareProcess(env,base,2);
  if (result) work->mxcImage=image;
  return result;
}
static napi_value BindMxc(napi_env env,napi_value* args) {
  auto w=Original<Work>(env,args[0],workTag);
  if (!w->job.value || !w->root.value || w->mxcImage.empty() || w->launcher.value || !w->resumed || w->stopping || RootExited(*w))
    throw std::runtime_error("Original Windows MXC launcher is unavailable");
  bool buffer=false; void* data=nullptr; size_t size=0;
  if (napi_is_buffer(env,args[1],&buffer)!=napi_ok || !buffer || napi_get_buffer_info(env,args[1],&data,&size)!=napi_ok
      || size!=16 || memcmp(data,"CQH1",4)) throw std::runtime_error("Invalid original Windows MXC ready frame");
  DWORD pid;
  ULONGLONG birth;
  memcpy(&pid, static_cast<const BYTE*>(data) + 4, sizeof(pid));
  memcpy(&birth, static_cast<const BYTE*>(data) + 8, sizeof(birth));
  if (!pid || pid>INT_MAX || !birth) throw std::runtime_error("Invalid original Windows MXC identity");
  JobHandle process; process.value=OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION|SYNCHRONIZE,FALSE,pid);
  Check(process.value!=nullptr,"Retain original Windows MXC process");
  if (WaitForSingleObject(process.value,0)!=WAIT_TIMEOUT || GetProcessId(process.value)!=pid) throw std::runtime_error("Original Windows MXC has already changed");
  FILETIME created,exit,kernel,user;
  Check(GetProcessTimes(process.value,&created,&exit,&kernel,&user),"Read original Windows MXC birth");
  ULARGE_INTEGER ticks{}; ticks.LowPart=created.dwLowDateTime; ticks.HighPart=created.dwHighDateTime;
  FILETIME launcherBorn;
  Check(GetProcessTimes(w->root.value,&launcherBorn,&exit,&kernel,&user),"Read original Windows launcher birth");
  if (ticks.QuadPart!=birth || CompareFileTime(&created,&launcherBorn)<0)
    throw std::runtime_error("Windows MXC process generation changed");
  auto identity=Inspect(static_cast<int>(pid)); auto actual=PrivateFilePath(identity.executable);
  if (identity.pid!=static_cast<int>(pid) || identity.parent!=w->identity.pid || identity.owner!=w->identity.owner
      || identity.started!=std::to_string(birth) || CompareStringOrdinal(actual.c_str(),-1,w->mxcImage.c_str(),-1,TRUE)!=CSTR_EQUAL)
    throw std::runtime_error("Windows MXC differs from the original launcher and image");
  CheckLimits(*w->parent);
  Membership(*w, w->root.value);
  Membership(*w, process.value);
  w->launcher.value = w->root.value;
  w->root.value = process.value;
  process.value = nullptr;
  w->identity=std::move(identity);
  napi_value result; napi_get_undefined(env,&result); return result;
}
static napi_value VerifyMxc(napi_env env,napi_value* args) {
  auto w=Original<Work>(env,args[0],workTag);
  if (!w->job.value || !w->launcher.value || w->mxcGranted || w->stopping || RootExited(*w)
      || WaitForSingleObject(w->launcher.value,0)!=WAIT_TIMEOUT) throw std::runtime_error("Original Windows MXC handoff no longer valid");
  CheckLimits(*w->parent);
  Membership(*w, w->root.value);
  Membership(*w, w->launcher.value);
  if (!HasProcessCapacity(env,*w->parent,0)) return nullptr;
  w->mxcGranted=true;
  napi_value result; napi_get_undefined(env,&result); return result;
}
static napi_value LauncherExited(napi_env env,napi_value* args) {
  auto w=Original<Work>(env,args[0],workTag);
  if (!w->job.value || !w->launcher.value || !w->mxcGranted || w->stopping) throw std::runtime_error("Windows MXC handoff is incomplete");
  DWORD state=WaitForSingleObject(w->launcher.value,0);
  if (state!=WAIT_TIMEOUT) {
    DWORD code=0;
    if (state!=WAIT_OBJECT_0 || !GetExitCodeProcess(w->launcher.value,&code) || code!=0)
      throw std::runtime_error("Original Windows MXC launcher did not complete its handoff");
  }
  napi_value value; napi_get_boolean(env,state==WAIT_OBJECT_0,&value); return value;
}
