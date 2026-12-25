Pod::Spec.new do |s|
  s.name = 'DuckpanelTestHooks'
  s.version = '1.0.0'
  s.summary = 'Device fixture test hooks'
  s.homepage = ''
  s.author = 'Duckpanel'
  s.license = 'MIT'
  s.source = { :git => '' }
  s.platform = :ios, '15.1'
  s.swift_version = '5.9'
  s.static_framework = true
  s.source_files = '**/*.swift'
  s.dependency 'ExpoModulesCore'
end
