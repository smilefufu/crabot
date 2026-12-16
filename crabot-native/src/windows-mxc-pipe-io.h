// A pending MXC byte stream must not occupy a shared Node worker. Keep the
// original overlapped operation and connection alive until the kernel completes.
struct MxcPipeIo {
  PipeConnection* connection;
  OVERLAPPED operation{};
  HANDLE wait = nullptr;
  napi_threadsafe_function signal = nullptr;
  napi_ref reference = nullptr;
  napi_deferred deferred = nullptr;
  std::vector<char> bytes;
  bool write;
  DWORD transferred = 0;
  DWORD error = ERROR_SUCCESS;
  MxcPipeIo(PipeConnection* c, bool writing) : connection(c), write(writing) {}
  ~MxcPipeIo() { if (operation.hEvent) CloseHandle(operation.hEvent); }
};
static void FinishMxcPipeIo(napi_env env, MxcPipeIo& item) {
  napi_value value;
  if (item.error == ERROR_BROKEN_PIPE && !item.write) item.transferred = 0;
  else if (item.error != ERROR_SUCCESS || (item.write && item.transferred != item.bytes.size())) {
    napi_create_error(env, nullptr, String(env, "Original Windows MXC pipe I/O did not complete"), &value);
    napi_reject_deferred(env, item.deferred, value);
    return;
  }
  if (item.write) napi_get_undefined(env, &value);
  else if (!item.transferred) napi_get_null(env, &value);
  else napi_create_buffer_copy(env, item.transferred, item.bytes.data(), nullptr, &value);
  napi_resolve_deferred(env, item.deferred, value);
}
static void CompleteMxcPipeIo(napi_env env, napi_value, void* context, void*) {
  std::unique_ptr<MxcPipeIo> item(static_cast<MxcPipeIo*>(context));
  if (item->wait) UnregisterWaitEx(item->wait, INVALID_HANDLE_VALUE);
  if (!env) return;
  if (!GetOverlappedResult(item->connection->handle, &item->operation, &item->transferred, FALSE)) item->error = GetLastError();
  FinishMxcPipeIo(env, *item);
  item->connection->active--;
  if (item->connection->closed) item->connection->Close();
  napi_delete_reference(env, item->reference);
}
static VOID CALLBACK WakeMxcPipeIo(PVOID data, BOOLEAN) {
  auto signal = static_cast<MxcPipeIo*>(data)->signal;
  napi_call_threadsafe_function(signal, nullptr, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(signal, napi_tsfn_release);
}
static napi_value MxcPipeOperation(napi_env env, napi_value* args, bool write) {
  auto connection = GetConnection(env, args[0]);
  if (connection->closed) throw std::runtime_error("Original Windows MXC pipe closed");
  auto item = std::make_unique<MxcPipeIo>(connection, write);
  if (write) {
    bool isBuffer = false; void* bytes = nullptr; size_t length = 0;
    if (napi_is_buffer(env,args[1],&isBuffer) != napi_ok || !isBuffer || napi_get_buffer_info(env,args[1],&bytes,&length) != napi_ok
        || !length || length > 65536) throw std::runtime_error("Invalid Windows MXC write size");
    item->bytes.assign(static_cast<char*>(bytes), static_cast<char*>(bytes)+length);
  } else item->bytes.resize(65536);
  item->operation.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  Check(item->operation.hEvent != nullptr, "Create Windows MXC completion event");
  napi_value promise;
  if (napi_create_promise(env, &item->deferred, &promise) != napi_ok) throw std::runtime_error("Could not retain Windows MXC completion");
  DWORD size = static_cast<DWORD>(item->bytes.size());
  BOOL completed = write ? WriteFile(connection->handle,item->bytes.data(),size,&item->transferred,&item->operation)
    : ReadFile(connection->handle,item->bytes.data(),size,&item->transferred,&item->operation);
  if (!completed) item->error = GetLastError();
  if (item->error != ERROR_IO_PENDING) { FinishMxcPipeIo(env,*item); return promise; }
  item->error = ERROR_SUCCESS;
  napi_value label = String(env,"Windows MXC pipe completion");
  bool held = napi_create_reference(env,args[0],1,&item->reference) == napi_ok;
  if (held && napi_create_threadsafe_function(env,nullptr,nullptr,label,1,1,nullptr,nullptr,item.get(),CompleteMxcPipeIo,&item->signal) == napi_ok
      && RegisterWaitForSingleObject(&item->wait,item->operation.hEvent,WakeMxcPipeIo,item.get(),INFINITE,WT_EXECUTEONLYONCE)) {
    connection->active++;
    item.release();
    return promise;
  }
  // The OVERLAPPED buffer cannot be released until the OS acknowledges cancellation.
  CancelIoEx(connection->handle,&item->operation);
  GetOverlappedResult(connection->handle,&item->operation,&item->transferred,TRUE);
  if (item->signal) napi_release_threadsafe_function(item->signal,napi_tsfn_abort);
  if (held) napi_delete_reference(env,item->reference);
  item->error=ERROR_OPERATION_ABORTED; FinishMxcPipeIo(env,*item); return promise;
}
static napi_value ReadMxcPipe(napi_env env,napi_value* args) { return MxcPipeOperation(env,args,false); }
static napi_value WriteMxcPipe(napi_env env,napi_value* args) { return MxcPipeOperation(env,args,true); }
static napi_value CloseMxcPipe(napi_env env,napi_value* args) {
  auto connection=GetConnection(env,args[0]);
  if (!connection->closed && connection->handle!=INVALID_HANDLE_VALUE) CancelIoEx(connection->handle,nullptr);
  connection->Close(); napi_value result; napi_get_undefined(env,&result); return result;
}
