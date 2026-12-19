#ifdef _WIN32
static std::wstring WindowsProcessArgument(napi_env env, napi_value value) {
  size_t length;
  if (napi_get_value_string_utf16(env, value, nullptr, 0, &length) != napi_ok || length > 32760) throw std::runtime_error("Invalid CLI path argument");
  std::vector<char16_t> text(length + 1);
  if (napi_get_value_string_utf16(env, value, text.data(), text.size(), &length) != napi_ok) throw std::runtime_error("Invalid CLI path argument");
  std::wstring result(reinterpret_cast<wchar_t*>(text.data()), length);
  if (result.find(L'\0') != std::wstring::npos) throw std::runtime_error("Invalid CLI path argument");
  return result;
}
static std::wstring WindowsQuoteProcessArgument(const std::wstring& text) {
  std::wstring result = L"\""; size_t slashes = 0;
  for (auto character : text) {
    if (character == L'\\') { slashes++; continue; }
    result.append(character == L'"' ? slashes * 2 + 1 : slashes, L'\\');
    slashes = 0; result += character;
  }
  result.append(slashes * 2, L'\\'); return result + L'"';
}
#endif
