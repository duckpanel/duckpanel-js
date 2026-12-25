require 'json'

# The runner copies the module into the app and installs the SDK there.
manifest = File.expand_path('../../../node_modules/@duckpanel/react-native/package.json', __dir__)
manifest = File.expand_path('../../../../../../package.json', __dir__) unless File.file?(manifest)
package = JSON.parse(File.read(manifest))

Pod::Spec.new do |s|
  s.name = 'DuckpanelTestHooks'
  s.version = '1.0.0'
  s.summary = 'Device fixture test hooks'
  s.homepage = package['homepage']
  s.author = 'Duckpanel'
  s.license = 'MIT'
  s.source = { :git => package['repository']['url'].delete_prefix('git+'), :tag => s.version.to_s }
  s.platform = :ios, '15.1'
  s.swift_version = '5.9'
  s.static_framework = true
  s.source_files = '**/*.swift'
  s.dependency 'ExpoModulesCore'
end
