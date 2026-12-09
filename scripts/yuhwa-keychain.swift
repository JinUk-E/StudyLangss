import Foundation
import Security

// The token arrives on stdin and is never passed as a command-line argument.
let service = "org.starlightforge.yuhwa.admin"
let account = "yuhwa-bridge"
let key: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                          kSecAttrService as String: service,
                          kSecAttrAccount as String: account]
let action = CommandLine.arguments.count == 2 ? CommandLine.arguments[1] : ""
if action == "read" {
    var query = key
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
          let data = result as? Data, data.count <= 256 else { exit(1) }
    FileHandle.standardOutput.write(data)
} else if action == "status" {
    let status = SecItemCopyMatching(key as CFDictionary, nil)
    if status == errSecSuccess { print("configured") }
    else if status == errSecItemNotFound { print("missing") }
    else { exit(1) }
} else if action == "save" {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard data.count > 0 && data.count <= 256 else { exit(1) }
    let updates = [kSecValueData as String: data] as CFDictionary
    let status = SecItemUpdate(key as CFDictionary, updates)
    if status == errSecItemNotFound {
        var item = key
        item[kSecValueData as String] = data
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { exit(1) }
    } else if status != errSecSuccess { exit(1) }
    print("saved")
} else { exit(1) }
